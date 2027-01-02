import type { PiManagedRequest } from "./pi-runner-protocol.js";
import { PiTurnResults, type TurnMarker, type TurnResult } from "./pi-turn-results.js";
// OPR.0.4.6.PI1 — the pane-hosted pi-runner (compiled entry in the daemon dist).
//
// The runner is what makes a Pi seat behave like a normal OpenRig tmux seat
// while everything underneath stays structured RPC:
//
//   pane stdin (rig send / human typing)  ──▶ RPC prompt (queued as a steer while busy) / follow_up
//   pi RPC events (typed JSONL)           ──▶ (a) human-readable pane mirror
//                                             (b) activity + session_identity
//                                                 POSTs to the daemon
//                                             (c) runner-state.json sidecar
//
// BR-1: activity/session identity derive ONLY from Pi's typed events +
// get_state — never pane scraping. BR-3: the pi child gets a deny-by-default
// env allowlist. BR-5: the trust flag is always explicit. Honest failure:
// a dead pi process prints the EXIT/ERROR marker and records `exited` in the
// sidecar — never a silently frozen pane.
//
// Only node builtins and local runner helpers are imported so the compiled
// entry stays runnable as `node <dist>/adapters/pi-runner.js` with no daemon deps.

import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { startPiRecoveryServer, type RunnerRecoveryReply } from "./pi-recovery-rpc.js";
import { sameSessionFile } from "./same-session-file.js";
import nodePath from "node:path";
import readline from "node:readline";
import { PassThrough, Writable } from "node:stream";
import stringWidth from "string-width";
import { StringDecoder } from "node:string_decoder";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { formatDaemonHostForUrl } from "./daemon-url.js";
import { displayLine, displayText } from "../domain/text-cut.js";
import { credentialTaint, judgeChargeProvenance, piCredentialEvidence, piCredentialNotice, type PiCredentialEvidence } from "./pi-readiness.js";
import { extractPiUsageFacts, parsePiSessionHeader, tiesPiForkHeader, type PiSessionBoundary, type PiUsageFact } from "../domain/pi-usage-facts.js";
import { validateLaunchWrapper } from "../domain/launch-wrapper.js";
import { readPlatformEnv } from "../domain/platform-env.js";
import { resolveWindowsCommand } from "../domain/windows-command.js";
import { alignPiSessionCwd, piSessionCwdNotice } from "./pi-session-cwd.js";
import { OpenRouterChargeLookup, openRouterGenerationFetcher, type ChargeProvenance } from "./pi-openrouter-charge.js";
import { OMP_MAX_FRAME_BYTES, OmpFrameDecoder, ompProtocolV2Limit } from "./omp-rpc-frame.js";
import {
  piSeatPaths, buildPiChildArgs, buildPiChildEnv, buildPendingRunnerState, parsePiRunnerState,
  PI_RUNNER_READY_MARKER, PI_RUNNER_EXIT_MARKER, PI_RUNNER_ERROR_MARKER, PI_PROVIDER_ENV_VARS, PI_RUNNER_LAUNCH_PATH_ENV,
  type PiRunnerState, type RunnerRuntime, type PiFinalRecord, type PiConversationOrigin,
} from "./pi-runner-protocol.js";
import { userHome } from "../openrig-compat.js";

/** Bind the selected account's credentials while retaining the seat's own Pi resources. */
export function preparePiAccount(agentDir: string, accountHome: string | undefined): void {
  fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  const marker = nodePath.join(agentDir, ".openrig-account");
  const auth = nodePath.join(agentDir, "auth.json");
  // Validate every explicit home, including the seat's own directory, before changing any link.
  if (accountHome) {
    const source = nodePath.join(accountHome, "auth.json");
    fs.accessSync(source, fs.constants.R_OK);
    if (!fs.statSync(source).isFile()) throw new Error("Selected Pi auth must be a file");
  }
  if (accountHome && fs.realpathSync(accountHome) !== fs.realpathSync(agentDir)) {
    const source = nodePath.join(accountHome, "auth.json");
    const current = fs.lstatSync(auth, { throwIfNoEntry: false });
    if (current && (!current.isSymbolicLink() || !fs.existsSync(marker))) {
      throw new Error("Existing Pi login is not a managed account link; use a confirmed account switch");
    }
    fs.rmSync(auth, { force: true });
    // Record ownership before linking so a crash between these writes is retryable.
    fs.writeFileSync(marker, accountHome, { mode: 0o600 });
    fs.symlinkSync(source, auth);
  } else if (!accountHome && fs.existsSync(marker)) {
    // A Pi login may have replaced the link since it was installed.
    if (fs.lstatSync(auth, { throwIfNoEntry: false })?.isSymbolicLink()) fs.rmSync(auth);
    fs.rmSync(marker);
  }
}

// ── Submitted input boundaries ─────────────────────────────────────────────
// Canonical TTY buffers can overflow before Node sees even the paste terminator.
// Use Node's line editor in raw mode, with only paste framing handled here.
export const MAX_PI_INPUT_BYTES = 1024 * 1024;

// ── The compose region's physical layout ──────────────────────────────────────────
// One layout model for painting, erasing and the caret: cells fill terminal rows
// greedily, a wide character that no longer fits wraps whole to the next row, and
// an explicit newline starts one. Every row the compositor paints or erases, and
// the caret it places, derives from here — measured with the daemon's string-width.

/** Where a compose region sits on screen, and where its caret lands. */
export interface ComposeLayout { rows: number; caretRow: number; caretColumn: number; }

const SEGMENTER = (() => {
  try {
    return new Intl.Segmenter(undefined, { granularity: "grapheme" });
  } catch {
    return null;
  }
})();

/** Grapheme clusters: what a terminal lays out. A ZWJ family emoji is one cluster
 *  taking two cells where its code points would sum to six; a combining mark adds none. */
export function* graphemesOf(text: string): Generator<string> {
  if (SEGMENTER) {
    for (const part of SEGMENTER.segment(text)) yield part.segment;
  } else {
    for (const character of text) yield character;
  }
}

const TAB_WIDTH = 8;

export function composeLayout(text: string, width: number, caret = text.length): ComposeLayout {
  if (!text) return { rows: 0, caretRow: 0, caretColumn: 0 };
  if (width <= 0) return { rows: text.split("\n").length, caretRow: 0, caretColumn: 0 };
  let row = 0;
  let column = 0;
  let caretRow = 0;
  let caretColumn = 0;
  let index = 0;
  const place = () => { caretRow = row; caretColumn = column; };
  for (const segment of graphemesOf(text)) {
    if (index === caret) place();
    if (segment === "\n") {
      row += 1;
      column = 0;
    } else if (segment === "\t") {
      // A tab advances to the next ordinary tab stop, clamped to the last column.
      column = Math.min((Math.floor(column / TAB_WIDTH) + 1) * TAB_WIDTH, width - 1);
    } else {
      const cells = Math.max(0, stringWidth(segment));
      if (column + cells > width) {
        row += 1;
        column = 0;
      }
      column += cells;
    }
    index += segment.length;
  }
  if (index === caret) place();
  return { rows: row + 1, caretRow, caretColumn };
}

// ── Pane text styles ───────────────────────────────────────────────────────
// Emphasis for the lines the runner itself writes. The words carry the meaning on their
// own — a plain log or a captured pane reads the same — so colour is an addition, never
// the only signal. Model output and the READY/EXITED/ERROR markers stay unstyled: adapters
// grep the transcript for those markers. NO_COLOR and a non-TTY output disable styling.
export interface PaneStyle {
  bold(text: string): string;
  dim(text: string): string;
  /** The operator's own lines: `you ▸ …`, `you (steer) ▸ …`. */
  commit(text: string): string;
  /** A failed tool call's verdict. */
  failed(text: string): string;
}

export function paneStyles(enabled: boolean): PaneStyle {
  const sgr = (open: string) => (text: string) => (enabled ? `\u001b[${open}m${text}\u001b[0m` : text);
  return { bold: sgr("1"), dim: sgr("2"), commit: sgr("1;36"), failed: sgr("1;31") };
}

const STYLE: PaneStyle = paneStyles(process.stdout.isTTY === true && !process.env.NO_COLOR);

// ── Pane live region (compose + status) ────────────────────────────────────────
// A seat pane is a plain terminal: one bottom live region holds the operator's draft
// and the runner's status line, and is erased and repainted around every transcript
// write. Nothing else may write at the cursor, or a draft freezes into scrollback and
// streamed text fuses with it mid-word. When the terminal's width is unknown the
// compositor places nothing — the pane falls back to plain output, and the draft,
// though still editable, is not drawn.

/** The live region a pane host repaints around transcript writes. */
export interface PaneCompositor {
  /** Bind the line editor the compose line renders from, and where its cursor sits. */
  attach(read: () => string, redraw: () => void, caretUp?: () => number, readCursor?: () => number): void;
  /** Unbind the editor; any held streamed tail is flushed and the live region is dropped. */
  detach(): void;
  /** A keystroke changed the draft: repaint the live region from readline's state. A
   *  draft that just went away flushes a held streamed tail first, as plain output would. */
  refresh(): void;
  /** Streamed model text: verbatim while no live region exists; once a draft or a
   *  status line is on the bottom, complete lines go above the region and an
   *  unfinished line is held, so no live line is split or frozen into scrollback. */
  transcript(text: string): void;
  /** One complete line of transcript. */
  line(text: string): void;
  /** A keypress is about to echo: close an open transcript line first, or the echo
   *  and the next streamed deltas would land on top of it. */
  beforeInput(): void;
  /** Pin the latest diagnostic on the region's diagnostic row. The transcript copy is the
   *  caller's; this pin is never the only copy. The seat's own status row is untouched. */
  diagnostic(text: string): void;
  /** Drop the pinned diagnostic. The seat's own status row stays. */
  clearStatus(): void;
  /** The seat's own status row above the diagnostic row: what it runs and the state the
   *  runner observed. Empty text clears it. */
  status(text: string): void;
  /** Before the submit commits: drop the draft line so no partial copy scrolls, and
   *  finish any held streamed line; the durable copy is the commit line below. */
  beforeSubmit(): void;
  /** Repaint the live region in place. */
  repaint(): void;
}

export function createPaneCompositor(out: NodeJS.WriteStream): PaneCompositor {
  /** The seat's own status row (`model · thinking:… · state`), and the pinned diagnostic
   *  below it. They are independent: a turn clears the pin and keeps the seat row. */
  let seat: string | null = null;
  let pinned: string | null = null;
  /** The status rows actually on screen, clipped when they were painted. A resize must
   *  size the region from these, not from the longer text they were set with. */
  let paintedSeat: string | null = null;
  let paintedPinned: string | null = null;
  /** The unfinished streamed line, as displayed above the status rows (null when it is not). */
  let paintedHeld: string | null = null;
  let readInput: (() => string) | null = null;
  let redrawLine: (() => void) | null = null;
  let held = "";
  let openLine = false;
  let screenRows = 0;
  let readCaretUp: (() => number) | null = null;
  let readCaretIndex: (() => number) | null = null;
  const widthKnown = () => typeof out.columns === "number" && out.columns > 0;
  const composeText = () => (readInput && redrawLine ? readInput() : "");
  const composeRows = () => {
    const text = composeText();
    return text && widthKnown() ? composeLayout(text, out.columns).rows : 0;
  };
  const clip = (text: string) => {
    const flat = text.replace(/[\r\n\t]+/g, " ").trimEnd();
    if (!widthKnown() || stringWidth(flat) < out.columns) return flat;
    let used = 0;
    let clipped = "";
    for (const segment of graphemesOf(flat)) {
      const cells = Math.max(0, stringWidth(segment));
      if (used + cells > out.columns - 1) break;
      clipped += segment;
      used += cells;
    }
    return `${clipped}\u2026`;
  };
  const eraseLines = (lines: number) => {
    let sequence = "";
    for (let index = 0; index < lines; index += 1) sequence += index === 0 ? "\r\u001b[2K" : "\u001b[1A\r\u001b[2K";
    if (sequence) out.write(sequence);
  };
  /** The visible tail of the held streamed line: at most the pane's spare rows, so a
   *  newline-free paragraph longer than the viewport never scrolls its own repaint —
   *  what scrolls stays in history, and the whole line is committed once when it ends. */
  const heldTail = (text: string): string => {
    const height = typeof out.rows === "number" && out.rows > 0 ? out.rows : 24;
    const budget = Math.max(1, height - 2
      - (seat !== null ? 1 : 0) - (pinned !== null ? 1 : 0) - composeRows());
    if (composeLayout(text, out.columns).rows <= budget) return text;
    // Bound by the final wrapped layout, ellipsis included: at an odd width a two-cell
    // character can't fill the last column, so a cell-count bound would overflow the
    // region. A shorter suffix never wraps to more rows, so bisect on its start.
    const graphemes = [...graphemesOf(text)];
    const fits = (start: number) =>
      composeLayout(`\u2026${graphemes.slice(start).join("")}`, out.columns).rows <= budget;
    let low = 0;
    let high = graphemes.length; // the ellipsis alone fits any budget
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (fits(mid)) high = mid;
      else low = mid + 1;
    }
    return `\u2026${graphemes.slice(low).join("")}`;
  };
  /** Rows this compositor has on screen, recorded when it painted them. Readline never writes
   *  to the terminal, so nothing else can change these rows behind the compositor's back —
   *  except a reflow, which the resize handler owns. */
  const paint = () => {
    // Without a width nothing can be placed, erased or measured; the status text is kept
    // and painted once a width is known (a resize or the next write calls back here).
    if (!widthKnown()) {
      paintedSeat = null;
      paintedPinned = null;
      paintedHeld = null;
      screenRows = 0;
      return;
    }
    // A transcript line a verbatim write left open must not be spliced by the region:
    // close it first, so the region starts on its own row and the line stays whole.
    if (openLine && (seat !== null || pinned !== null || composeRows() > 0)) {
      out.write("\n");
      openLine = false;
    }
    paintedSeat = seat !== null ? clip(seat) : null;
    paintedPinned = pinned !== null ? clip(pinned) : null;
    const statusRows = [paintedSeat, paintedPinned].filter((text): text is string => text !== null);
    // An in-progress streamed line stays visible as the region's first row while a status
    // row is painted — bounded to the pane's spare rows so its own repaint never scrolls;
    // without one the pane keeps its verbatim fallback and the line is held until it ends.
    paintedHeld = statusRows.length > 0 && held.length > 0 ? heldTail(held) : null;
    let heldRows = 0;
    if (paintedHeld !== null) {
      out.write(paintedHeld);
      out.write("\n");
      heldRows = Math.max(1, composeLayout(paintedHeld, out.columns).rows);
    }
    for (const text of statusRows) {
      out.write(text);
      out.write("\n");
    }
    const rows = composeRows();
    if (rows) redrawLine?.();
    screenRows = heldRows + statusRows.length + (rows || (heldRows + statusRows.length > 0 ? 1 : 0));
    // Only a painted region closes an open transcript line. With nothing painted the
    // cursor still sits on the line a flush left open, and the next keystroke belongs
    // to that line's context, not to a fresh one.
    if (screenRows > 0) openLine = false;
  };
  const eraseScreen = () => {
    // Nothing painted: there is no region to erase, and stepping down from a stale
    // caret count would move the cursor off the transcript line it is still on.
    if (screenRows === 0) return;
    const down = readCaretUp ? readCaretUp() : 0;
    if (down > 0) out.write(`\u001b[${down}B`);
    eraseLines(screenRows);
    screenRows = 0;
  };
  const flushHeld = () => {
    if (!held) return;
    out.write(held.endsWith("\n") ? held : `${held}\n`);
    held = "";
    openLine = false;
  };
  const writeVerbatim = (text: string) => {
    out.write(text);
    openLine = !text.endsWith("\n");
  };
  const writeAbove = (text: string) => {
    eraseScreen();
    out.write(text.endsWith("\n") ? text : `${text}\n`);
    paint();
  };
  // A tile attaching or detaching reflows the pane, and the terminal keeps the cursor on
  // its character. So the old paint now occupies exactly what the new width says it does:
  // the pinned status wraps to ceil(cells/columns) rows, the draft to its layout rows.
  // Move down to the region's last row — past the lines below the caret — erase exactly
  // that many rows, and repaint at the new width. No max(): under-erasing leaves a stale
  // copy of a wrapped status, over-erasing drops a transcript line off the screen.
  const onResize = () => {
    if (!widthKnown()) {
      screenRows = 0;
      return;
    }
    if (screenRows === 0) {
      // Nothing painted: nothing to erase. A line a verbatim write left open is closed
      // so the retained region starts on its own row instead of splicing into it.
      if (openLine) {
        out.write("\n");
        openLine = false;
      }
      paint();
      return;
    }
    const draft = composeText();
    const layout = draft ? composeLayout(draft, out.columns, readCaretIndex ? readCaretIndex() : draft.length) : null;
    const draftRows = layout ? layout.rows : 0;
    const statusLines = [paintedSeat, paintedPinned].reduce((sum, text) =>
      text !== null ? sum + Math.max(1, Math.ceil(stringWidth(text) / out.columns)) : sum, 0);
    // The held streamed row reflowed at the new width: a long partial line wraps here too.
    const heldLines = paintedHeld !== null ? composeLayout(paintedHeld, out.columns).rows : 0;
    const down = layout ? layout.rows - 1 - layout.caretRow : 0;
    if (down > 0) out.write(`\u001b[${down}B`);
    // Status and held rows without a draft also own the blank row their trailing newline
    // left the cursor on — the same row paint() counts into screenRows.
    eraseLines(heldLines + statusLines + (draftRows || (heldLines + statusLines > 0 ? 1 : 0)));
    screenRows = 0;
    paint();
  };
  out.on("resize", onResize);
  const pane: PaneCompositor = {
    attach(read, redraw, caretUp, readCursor) {
      readInput = read;
      redrawLine = redraw;
      readCaretUp = caretUp ?? null;
      readCaretIndex = readCursor ?? null;
    },
    detach() {
      eraseScreen();
      flushHeld();
      readInput = null;
      redrawLine = null;
      readCaretUp = null;
      readCaretIndex = null;
      // The region is gone; nothing of it may be repainted after the pane falls back.
      seat = null;
      pinned = null;
      paintedSeat = null;
      paintedPinned = null;
      paintedHeld = null;
      openLine = false;
      screenRows = 0;
    },
    refresh() {
      eraseScreen();
      // With no region left, an unfinished streamed line goes out verbatim so the
      // next delta continues it on the same row instead of splitting mid-word.
      if (held && (!widthKnown() || (pinned === null && seat === null)) && !composeText()) {
        writeVerbatim(held);
        held = "";
      }
      paint();
    },
    transcript(text) {
      if (!text) return;
      if (!widthKnown() || (pinned === null && seat === null && composeRows() === 0 && screenRows === 0)) {
        if (held) {
          writeVerbatim(held);
          held = "";
        }
        writeVerbatim(text);
        return;
      }
      held += text;
      const first = held.indexOf("\n");
      if (first < 0) {
        // A delta with no newline yet must still show as it streams: repaint the region
        // (the painted tail is bounded) while a status row is painted.
        if (seat !== null || pinned !== null) {
          eraseScreen();
          paint();
        }
        return;
      }
      // Drain every complete line in one batch: erase once, write them above in order,
      // then repaint. Painting the remainder between lines would scroll a long chunk.
      const last = held.lastIndexOf("\n");
      const complete = held.slice(0, last + 1);
      held = held.slice(last + 1);
      eraseScreen();
      out.write(complete);
      openLine = false;
      paint();
    },
    line(text) {
      pane.transcript(`${text}\n`);
    },
    beforeInput() {
      if (!openLine) return;
      out.write("\n");
      openLine = false;
    },
    diagnostic(text) {
      // Without a known width there is no region to pin into. Callers already wrote
      // the transcript copy; printing here would duplicate it.
      if (!widthKnown()) return;
      if (openLine) {
        out.write("\n");
        openLine = false;
      }
      eraseScreen();
      pinned = text;
      paint();
    },
    clearStatus() {
      if (pinned === null) return;
      eraseScreen();
      pinned = null;
      paint();
    },
    status(text) {
      const next = text ? text : null;
      if (next === seat) return;
      // Without a width nothing is painted or measured, but the text is kept: the next
      // resize (or paint with a width) shows the state it named, instead of dropping it
      // until some later state change.
      if (!widthKnown()) {
        seat = next;
        return;
      }
      eraseScreen();
      seat = next;
      paint();
    },
    beforeSubmit() {
      eraseScreen();
      openLine = false;
      flushHeld();
    },
    repaint() {
      paint();
    },
  };
  return pane;
}

/** #5224: after a hangup the pty is gone, and restoring its modes throws EIO. */
function ignoreGonePty(restore: () => unknown): void {
  try { restore(); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EIO") throw error;
  }
}

export function createRunnerInput(
  input: NodeJS.ReadableStream & { readonly isTTY?: boolean; readonly isRaw?: boolean; setRawMode: (raw: boolean) => unknown },
  output: NodeJS.WritableStream & { readonly isTTY?: boolean; readonly columns?: number; readonly rows?: number },
  onSubmit: (block: string) => void,
  pane?: PaneCompositor,
): readline.Interface {
  const say = (text: string) => {
    if (pane) {
      pane.line(text);
      pane.diagnostic(text);
    } else {
      output.write(`${text}\n`);
    }
  };
  const reject = () => {
    say("[pi-runner] input rejected: maximum 1048576 UTF-8 bytes; send a smaller message. Ctrl-C clears unfinished input.");
  };
  const submit = (block: string) => {
    if (Buffer.byteLength(block) > MAX_PI_INPUT_BYTES) reject();
    else if (block.trim()) onSubmit(block);
  };
  // A pipe has no kernel line limit or terminal editing; each line is a message.
  if (!input.isTTY || !output.isTTY) {
    return readline.createInterface({ input, crlfDelay: Infinity }).on("line", submit);
  }

  const [major = 0, minor = 0, patch = 0] = process.versions.node.split(".").map(Number);
  const batchText = (major === 22 && (minor === 21 || (minor === 22 && patch === 0)))
    || (major === 24 && minor >= 9 && (minor < 11 || (minor === 11 && patch <= 1)))
    || (major === 25 && (minor === 0 || (minor === 1 && patch === 0)));
  const keys = new PassThrough();
  const editorInput = batchText ? new PassThrough() : keys;
  // Readline edits against a discard sink: it must never draw on the terminal, because
  // _refreshLine does moveCursor(0, -prevRows) + clearScreenDown(), which erases whatever the
  // compositor put above the draft. The compositor owns every terminal byte instead.
  const sink = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  // Readline wraps its edit against output.columns; carry the terminal's geometry onto the sink.
  Object.assign(sink, { columns: output.columns, rows: output.rows });
  let caretUp = 0;
  const renderCompose = () => {
    const text = `${editor.line ?? ""}`;
    if (!text) return;
    const width = typeof output.columns === "number" && output.columns > 0 ? output.columns : 0;
    output.write(text);
    if (!width) return;
    const cursor = Math.max(0, Math.min(Number(editor.cursor) || 0, text.length));
    const layout = composeLayout(text, width, cursor);
    caretUp = layout.rows - 1 - layout.caretRow;
    if (caretUp > 0) output.write(`\u001b[${caretUp}A`);
    output.write("\r");
    if (layout.caretColumn > 0) output.write(`\u001b[${layout.caretColumn}C`);
  };
  pane?.attach(() => `${editor.line ?? ""}`, renderCompose, () => caretUp, () => Math.max(0, Math.min(Number(editor.cursor) || 0, `${editor.line ?? ""}`.length)));

  const editor = readline.createInterface({
    input: editorInput, output: sink, terminal: true, prompt: "", historySize: 0, crlfDelay: Infinity,
  });
  // Node forces dumb-terminal mode without editing if TERM=dumb. When terminal: true
  // was requested, remove the dumb-mode override so VT100 line editing is preserved.
  if (Object.prototype.hasOwnProperty.call(editor, "_ttyWrite")) {
    delete (editor as any)._ttyWrite;
  }

  const decoder = new StringDecoder("utf8");
  let pending = "";
  let paste: string | null = null;
  let pasteBytes = 0;
  let discarded = false;
  const setLine = (line: string, cursor: number) => {
    // Node documents changing rl.line together with rl.cursor. The installed
    // typings mark them readonly, so assign this pair through one explicit seam.
    Object.assign(editor, { line, cursor });
    pane?.refresh();
  };
  const clear = () => setLine("", 0);
  // Node 22.21–22.22.0 (also some 24/25 releases) appends batched text after
  // cursor edits. Decode keys with Node, then write each plain-text run at once;
  // controls flush that run first. Fixed Node keeps its original undo grouping.
  let typed = "";
  const flushTyped = () => {
    if (!typed) return;
    const text = typed;
    typed = "";
    editor.write(text);
  };
  const keypress = (text: string | undefined, key: readline.Key) => {
    if (text && !key.ctrl && !key.meta && !/[\u0000-\u001f\u007f]/.test(text)) typed += text;
    else {
      flushTyped();
      editor.write(text ?? "", key);
    }
  };
  if (batchText) {
    readline.emitKeypressEvents(keys);
    keys.on("keypress", keypress);
  }
  const consume = (text: string) => {
    if (paste === null) {
      pane?.beforeInput();
      keys.write(text);
      if (batchText) flushTyped();
    } else if (!discarded) {
      pasteBytes += Buffer.byteLength(text);
      if (pasteBytes > MAX_PI_INPUT_BYTES) {
        paste = "";
        discarded = true;
        clear();
        reject();
      } else paste += text;
    }
  };
  const receive = (chunk: Buffer) => {
    pending += decoder.write(chunk);
    while (pending) {
      const marker = paste === null ? "\u001b[200~" : "\u001b[201~";
      const boundary = pending.indexOf(marker);
      const interrupt = pending.indexOf("\u0003");
      const at = boundary < 0 ? interrupt : interrupt < 0 ? boundary : Math.min(boundary, interrupt);
      if (at < 0) {
        // Retain only a possible split marker; normal editing keys go to Node.
        let tail = Math.min(marker.length - 1, pending.length);
        while (tail && !marker.startsWith(pending.slice(-tail))) tail--;
        consume(pending.slice(0, pending.length - tail));
        pending = pending.slice(pending.length - tail);
        break;
      }
      consume(pending.slice(0, at));
      pending = pending.slice(at + (at === interrupt ? 1 : marker.length));
      if (at === interrupt) {
        paste = null;
        discarded = false;
        clear();
        say("[pi-runner] input cleared");
        onSubmit("/abort");
      } else if (paste === null) {
        paste = "";
        pasteBytes = 0;
        discarded = false;
      } else {
        if (!discarded) {
          const line = editor.line.slice(0, editor.cursor) + paste + editor.line.slice(editor.cursor);
          if (Buffer.byteLength(line) > MAX_PI_INPUT_BYTES) { clear(); reject(); }
          else {
            // rl.write(text) treats pasted newlines as submits. These public
            // editing fields insert the whole literal paste without submitting.
            setLine(line, editor.cursor + paste.length);
          }
        }
        paste = null;
      }
    }
    pane?.refresh();
  };
  const wasRaw = input.isRaw ?? false;
  const end = () => editor.close();
  input.setRawMode(true);
  output.write("\u001b[?2004h");
  input.on("data", receive);
  input.once("end", end);
  editor.on("line", (line) => {
    pane?.beforeSubmit();
    submit(line);
  });
  editor.once("close", () => {
    input.removeListener("data", receive);
    input.removeListener("end", end);
    ignoreGonePty(() => input.setRawMode(wasRaw));
    ignoreGonePty(() => input.pause());
    keys.removeListener("keypress", keypress);
    keys.destroy();
    ignoreGonePty(() => pane?.detach());
    if (editorInput !== keys) editorInput.destroy();
    ignoreGonePty(() => output.write("\u001b[?2004l"));
  });
  return editor;
}

// ── Pi event → mirror + activity mapping (pure, hermetically testable) ──────

export interface MirrorAndActivity {
  /** Lines to print to the pane (already human-readable). */
  mirrorLines: string[];
  /** Raw text to append to the current mirror line (streamed deltas). */
  mirrorAppend?: string;
  /** Activity POST payload (hookEvent/subtype), when the event maps to one. */
  activity?: { hookEvent: string; subtype: string | null };
  /** Streaming-state transition, when the event carries one. */
  streaming?: boolean;
  /** A typed terminal failure; the core coalesces its exhausted-retry notice. */
  errorNotice?: string;
}

// Pi reports missing credentials through RPC errors and terminal model failures.
// Add only fixed setting/variable names; never inspect or repeat credential values.
function piCredentialHint(message: string): string {
  const match = /^No API key found for ([a-z0-9-]+)\b/i.exec(message.trim());
  if (!match) return "";
  const provider = match[1]!.toLowerCase();
  const key = Object.hasOwn(PI_PROVIDER_ENV_VARS, provider) ? PI_PROVIDER_ENV_VARS[provider] : undefined;
  return key
    ? ` For managed Pi, set ${key} in the daemon environment and add ${key} to recovery.provider_auth_env_allowlist. Use model ${provider}/<id>, then restart the daemon and relaunch the seat. Default Pi logins are not automatically shared.`
    : " For managed Pi, configure this provider in the seat's PI_CODING_AGENT_DIR (auth.json or models.json). Its key is not in OpenRig's Pi environment passthrough map; default Pi logins are not automatically shared.";
}

/** The first usable diagnostic, on one line with control characters removed. Empty or control-only fields must not hide
 *  a later usable one. */
function diagnosticText(details: unknown[]): string {
  return details.map(detail => typeof detail === "string" ? displayLine(detail) : "").find(Boolean) ?? "";
}
/** A runner-owned label for the pane (a configured model or effort): painted as given, so
 *  terminal controls and bidi/format characters are neutralized first, as diagnostics are. */
function paneLabel(text: string): string {
  return displayLine(text);
}


function errorNotice(details: unknown[], runtime: RunnerRuntime | string): string {
  const text = diagnosticText(details);
  const marker = runtime === "omp" ? "[omp-runner] ERROR" : PI_RUNNER_ERROR_MARKER;
  return `${marker} ${displayText(text) || "request failed"}${runtime === "pi" ? piCredentialHint(text) : ""}`;
}

/** The one model-failure detector for both runtimes. Pi and OMP report a
 *  provider/auth failure on the assistant message itself and still end the
 *  turn normally; OMP repeats the message on turn_end, and either runtime can
 *  announce it again when automatic retries exhaust. The core coalesces the
 *  repeats into one notice per failure. */
function modelErrorNotice(event: Record<string, unknown>, runtime: RunnerRuntime | string): { errorNotice?: string } {
  if (event.type === "auto_retry_end") {
    return event.success === false ? { errorNotice: errorNotice([event.finalError, event.error], runtime) } : {};
  }
  const message = event.message as Record<string, unknown> | undefined;
  if (message?.role === "assistant" && message.stopReason === "error") {
    return { errorNotice: errorNotice([message.errorMessage, message.error, event.error], runtime) };
  }
  return {};
}

export function mapPiEvent(event: Record<string, unknown>, runtime: RunnerRuntime | string = "pi", style: PaneStyle = STYLE): MirrorAndActivity {
  const type = typeof event.type === "string" ? event.type : "";
  switch (type) {
    case "agent_start":
      return { mirrorLines: [], activity: { hookEvent: "active", subtype: "agent_start" }, streaming: true };
    case "agent_end":
      return runtime === "omp" && event.isTerminal === false
        ? { mirrorLines: [], streaming: true }
        : { mirrorLines: [""], activity: { hookEvent: "Stop", subtype: "agent_end" }, streaming: false };
    case "turn_end":
      return runtime === "pi" || runtime === "omp"
        ? { mirrorLines: [], ...modelErrorNotice(event, runtime) } : { mirrorLines: [] };
    case "turn_start":
      // Some turn paths omit agent_start; turn_start still opens a turn, so it reports the seat
      // working and opens the streaming flag — the beat must cover a turn whose only opening
      // event was turn_start, or a long quiet turn on that path still loses its working state.
      return { mirrorLines: [], activity: { hookEvent: "active", subtype: "turn_start" }, streaming: runtime === "omp" ? undefined : true };
    case "message_start":
      return { mirrorLines: [] };
    case "message_update": {
      // Pi streams assistant text as `assistantMessageEvent` text_delta
      // records. Only the delta is mirrored: Pi 0.84.0 dropped the cumulative
      // `message` from RPC message_update, and older Pi sent it alongside the
      // same deltas, so appending it repeated the growing text. Thinking and
      // tool-call argument deltas stay out of the pane; tool calls get their
      // own one-line summaries from tool_execution_*.
      // OMP and Pi both provide text_delta frames. The enclosing message is a
      // cumulative snapshot, not another delta: appending it duplicates replies.
      const update = event.assistantMessageEvent as Record<string, unknown> | undefined;
      const hasDelta = update?.type === "text_delta" && typeof update.delta === "string";
      const delta = hasDelta ? update.delta as string : "";
      return delta ? { mirrorLines: [], mirrorAppend: delta } : { mirrorLines: [] };
    }
    case "message_end":
      // The message text already streamed via message_update appends; this
      // terminates the line. (mapPiEvent is stateless, so a hypothetical
      // updates-carried-nothing case is a VM-calibration follow-up, not
      // silently guessed here.)
      return { mirrorLines: [""], ...modelErrorNotice(event, runtime) };
    case "tool_execution_start": {
      const tool = typeof event.toolName === "string" ? event.toolName : (typeof event.name === "string" ? event.name : "tool");
      return { mirrorLines: [`  ${style.dim(`⚙ ${tool} …`)}`], activity: { hookEvent: "PreToolUse", subtype: tool } };
    }
    case "tool_execution_end": {
      const tool = typeof event.toolName === "string" ? event.toolName : (typeof event.name === "string" ? event.name : "tool");
      const failed = event.isError === true || event.error != null;
      return { mirrorLines: [`  ${style.dim(`⚙ ${tool}`)} ${failed ? style.failed("FAILED") : "done"}`] };
    }
    case "queue_update":
      return { mirrorLines: [] };
    case "compaction_start":
      return { mirrorLines: [`[${runtime}] compacting context…`], activity: { hookEvent: "active", subtype: "compaction" } };
    case "compaction_end": {
      // Pi's compaction_end says `aborted` when it was cancelled, and carries `errorMessage` when it failed and wrote no
      // summary (Pi's docs/rpc.md). An end that names neither is done.
      const failure = displayText(diagnosticText([event.errorMessage]));
      return { mirrorLines: [event.aborted === true ? `[${runtime}] compaction cancelled`
        : failure ? `[${runtime}] compaction failed: ${failure}` : `[${runtime}] compaction done`],
        ...(runtime === "pi" ? { activity: { hookEvent: "Stop", subtype: "compaction" } } : {}) };
    }
    // OMP names its automatic compaction separately. Pi keeps main's mapping
    // (unmapped), so an idle Pi seat never reads as running after one.
    case "auto_compaction_start":
      return runtime === "omp"
        ? { mirrorLines: ["[omp] compacting context…"], activity: { hookEvent: "active", subtype: "compaction" } }
        : { mirrorLines: [] };
    case "auto_compaction_end":
      return runtime === "omp" ? { mirrorLines: ["[omp] compaction done"] } : { mirrorLines: [] };
    case "auto_retry_start":
      return { mirrorLines: ["[pi] transient error — retrying"], activity: { hookEvent: "active", subtype: "auto_retry" } };
    case "auto_retry_end": {
      const notice = modelErrorNotice(event, runtime);
      return notice.errorNotice ? { mirrorLines: [""], ...notice } : { mirrorLines: [] };
    }
    case "extension_error": {
      const message = typeof event.message === "string" ? event.message : "extension error";
      return { mirrorLines: [`${PI_RUNNER_ERROR_MARKER} extension: ${message}`] };
    }
    default:
      return { mirrorLines: [] };
  }
}

// ── The runner core (injected effects; owns protocol state) ─────────────────

export interface RunnerIo {
  /** Retries transport failures; false means permanent authority/receipt refusal. */
  postRunner?(payload: Record<string, unknown>): Promise<boolean>;
  withdrawNativeTurn?(payload: Record<string, unknown>): Promise<{ confirmed: boolean; notThisTurn?: boolean; pendingSubmissions?: number } | null>;
  /** Write one JSONL command to pi stdin. */
  sendRpc(cmd: Record<string, unknown>): void;
  /** Print a full line to the pane. */
  mirrorLine(line: string): void;
  /** Append raw text to the current pane line (streamed deltas). */
  mirrorAppend(text: string): void;
  /** Pin a copy of a diagnostic on the pane's status line, when the pane provides one.
   *  The transcript copy is written by the caller; this pin is never the only copy. */
  diagnostic?(text: string): void;
  /** Drop a pinned status line at the start of a new agent turn. */
  clearStatus?(): void;
  /** Paint the seat's own status row (what it runs, and the state the runner observed).
   *  Always plain text: the pane clips and repaints it, and an empty string clears it. */
  status?(text: string): void;
  /** POST to the daemon activity endpoint. May resolve to the parsed JSON
   *  response (null on transport failure) so identity delivery can retry. */
  postActivity(payload: Record<string, unknown>): void | Promise<Record<string, unknown> | null>;
  /** Persist the runner-state sidecar. */
  writeSidecar(state: PiRunnerState): void;
  /** OMP and Pi can announce a path before a session file exists. */
  sessionFileExists?(path: string): boolean;
  /** Terminate OMP when get_state cannot establish a resumable seat. */
  stopChild?(): void;
  /** OPR.0.7.0.2 (only with --usage-facts): POST usage facts from persisted entries to the daemon. Best-effort;
   *  resolves true only when the daemon accepted them. */
  postUsageFacts?(payload: Record<string, unknown>): Promise<boolean | { charged: string[] }>;
  /** OPR.0.7.0.2 K4 (only with --openrouter-charge): queue OpenRouter charge lookups for facts the daemon stored;
   *  `charged` already have a charge there. */
  enqueueChargeLookups?(piSessionId: string, items: Array<{ fact: PiUsageFact; provenance: ChargeProvenance }>, charged: ReadonlySet<string>): void;
  /** OPR.0.7.0.2 K4: Pi's OpenRouter credential metadata now (taken at start and at every refresh). */
  credentialEvidence?(): PiCredentialEvidence;
  /** The first line of a Pi session file (its header), or null when it can't be read. */
  readFirstLine?(path: string): string | null;
  /** The entry ids of a complete, valid Pi session file (a fork's parent); null when it isn't one. Never blocks. */
  readSessionEntryIds?(path: string): Promise<ReadonlySet<string> | null>;
  /** #1275: the id of the last complete non-header entry in a local session file, read from its tail without scanning history. */
  readLastEntryId?(path: string): string | null;
  now(): string;
}

/** #5224: whether the sidecar is still this launch's. A missing or unreadable one counts as another's. */
function sidecarIsOwn(path: string, state: PiRunnerState, files: Pick<typeof fs, "readFileSync">): boolean {
  try {
    const current = parsePiRunnerState(files.readFileSync(path, "utf8"));
    return current !== null && current.launchId === state.launchId;
  } catch {
    return false;
  }
}

/** `onlyOwn`, set once a stop has begun, leaves a newer launch's sidecar in place. */
export function writePiRunnerSidecar(path: string, state: PiRunnerState, onlyOwn = false): void {
  const temporary = `${path}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
  if (onlyOwn && !sidecarIsOwn(path, state, fs)) fs.unlinkSync(temporary);
  else fs.renameSync(temporary, path);
}

/** #5224: how long a stop waits for Pi's exit and the close of its output. Every known shutdown limit is above it. */
export const PI_STOP_WAIT_MS = 5_000;

type SidecarFiles = Pick<typeof fs,
  "openSync" | "writeFileSync" | "fsyncSync" | "closeSync" | "renameSync" | "readFileSync" | "unlinkSync">;

/**
 * #5224: the runner's last sidecar write. Synced before and after the rename, so it survives a power cut whole.
 * It leaves a sidecar that is no longer this launch's as it is.
 */
export function writePiRunnerFinalSidecar(path: string, state: PiRunnerState, files: SidecarFiles = fs): void {
  const temporary = `${path}.${process.pid}.tmp`;
  const file = files.openSync(temporary, "w", 0o600);
  try {
    files.writeFileSync(file, JSON.stringify(state));
    files.fsyncSync(file);
  } finally {
    files.closeSync(file);
  }
  if (!sidecarIsOwn(path, state, files)) {
    files.unlinkSync(temporary);
    return;
  }
  files.renameSync(temporary, path);
  // Windows can't open a folder to sync it; the record is already in place there.
  if (process.platform === "win32") return;
  const folder = files.openSync(nodePath.dirname(path), "r");
  try { files.fsyncSync(folder); } finally { files.closeSync(folder); }
}

type Listens = Pick<NodeJS.EventEmitter, "on">;

export interface PiStopDeps {
  core: Pick<RunnerCore, "beginStop" | "handlePiExit" | "sidecarState" | "finalRecord">;
  /** The pane's input and output (the runner's stdin and stdout). */
  input: Listens;
  output: Listens;
  child: Listens & { stdin: { end(): void }; stdout: Listens };
  signals: Listens;
  clock: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(timer: unknown): void };
  /** Writes the sidecar that ends this launch. */
  write(state: PiRunnerState): void;
  /** Stop reading the pane and the managed channel. */
  onStop(): void;
  /** End the runner; `now` skips whatever is still pending. */
  end(code: number, now: boolean): void;
  waitMs?: number;
}

/**
 * #5224: the Pi runner's stop. A signal, the end of pane input or Pi's own exit ends Pi's input, waits for Pi to exit
 * and its output to close (so everything it wrote has been read), and then writes `exited` and the final record as one
 * write. A repeated SIGTERM or a SIGINT ends the runner at once: before that write it leaves no final record, and
 * after it the record stays.
 */
export function installPiStop(deps: PiStopDeps): void {
  let stopping = false;
  let terminated = false;
  let done = false;
  /** The code the finished stop ends with. */
  let endingWith: number | null = null;
  let outputClosed = false;
  let exit: { code: number | null; at: string } | null = null;
  let signal: string | null = null;
  let timer: unknown;

  const write = (withFinal: boolean) => {
    if (!exit) return;
    const state = deps.core.sidecarState({
      ready: false, exited: exit, ...(withFinal ? { final: deps.core.finalRecord(signal) } : {}),
    });
    // A failed write leaves no final record, which reads unknown.
    try { deps.write(state); } catch { /* best-effort, as every sidecar write is */ }
  };
  const finish = (withFinal: boolean, now = false, code?: number) => {
    if (done) return;
    done = true;
    deps.clock.clearTimeout(timer);
    write(withFinal);
    // A stop someone asked for is a clean exit; Pi exiting by itself keeps its code.
    endingWith = code ?? (signal !== null ? 0 : exit?.code ?? 1);
    deps.end(endingWith, now);
  };
  const settle = () => { if (exit && outputClosed) finish(true); };
  const begin = (cause: string | null) => {
    if (stopping) return;
    stopping = true;
    signal = cause;
    deps.signals.on("SIGINT", () => abort());
    deps.onStop();
    deps.core.beginStop();
    try { deps.child.stdin.end(); } catch { /* Pi is already gone */ }
    timer = deps.clock.setTimeout(() => finish(false), deps.waitMs ?? PI_STOP_WAIT_MS);
  };
  const abort = () => {
    // Finished but not yet exited: end now, and leave what was written.
    if (endingWith !== null) return deps.end(endingWith, true);
    if (done) return;
    done = true;
    deps.clock.clearTimeout(timer);
    deps.end(1, true);
  };

  deps.signals.on("SIGTERM", () => {
    if (terminated) return abort();
    terminated = true;
    begin("SIGTERM");
  });
  // Hangups after a stop has begun are part of the same stop: a shutdown delivers them within milliseconds.
  deps.signals.on("SIGHUP", () => begin("SIGHUP"));
  deps.input.on("end", () => begin("pane-input-end"));
  deps.input.on("error", () => begin("pane-input-error"));
  // The pty may already be gone; a failed write to it must not end the runner.
  deps.output.on("error", () => {});
  deps.child.stdout.on("close", () => { outputClosed = true; settle(); });
  const exited = (code: number | null) => {
    if (exit || done) return;
    exit = { code, at: new Date().toISOString() };
    // Pi's exit begins the stop, so whatever handling it writes is already checked.
    deps.core.beginStop();
    deps.core.handlePiExit(code, { deferSidecar: true });
    begin(null);
    settle();
  };
  deps.child.on("exit", (code: number | null) => exited(code));
  deps.child.on("error", (error: NodeJS.ErrnoException) => {
    // Pi never ran: the launch's exit is recorded at once, with nothing to say about a conversation.
    const code = error.code === "ENOENT" ? 127 : 1;
    exited(code);
    finish(false, false, code);
  });
}

const GET_STATE_ID = "pi-runner-get-state";
/** The reserved manual-compaction input carries its attempt id in the RPC id, so a
 *  reply and the sidecar record can name exactly the request OpenRig made. */
const COMPACT_ID = "pi-runner-compact:";
const CATCH_UP_ID = "pi-runner-catch-up";
const CURSOR_REFRESH_ID = "pi-runner-cursor-refresh";
const NEGOTIATE_ID = "omp-runner-negotiate";
const MAX_PENDING_CURSOR_REFRESHES = 16;
/** #1275: completed turns a pending unanchored full read blocks new full reads before being treated as lost. */
export const MAX_UNANCHORED_REFRESH_HOLD_TURNS = 3;
const UNKNOWN_SINCE_CODE = "unknown_since";
const UNKNOWN_ENTRIES_CURSOR_RE = /^unknown entries cursor\b/i;
const ENTRY_NOT_FOUND_RE = /^entry not found\b/i;
const OVERSIZED_RESTORE_ERROR_RE = /\bexceeded the transport limit\b|\breassembly limit\b/i;
const OVERSIZED_REASSEMBLY_DROP_RE = /\babove the \d+-byte reassembly limit$/;

function isUnknownCursorError(detail: string, code: string | undefined): boolean {
  return code === UNKNOWN_SINCE_CODE
    || UNKNOWN_ENTRIES_CURSOR_RE.test(detail)
    || ENTRY_NOT_FOUND_RE.test(detail);
}
/** RPC commands that carry operator input. Their failure means the seat
 *  cannot do the requested work; other command failures are not attention. */
const INPUT_COMMANDS: Record<string, true> = { prompt: true, steer: true, follow_up: true };

/** OPR.0.7.0.2: the largest fork parent read to decide a header tie; a larger parent leaves the tie unknown. */
const PARENT_SESSION_READ_LIMIT_BYTES = 64 * 1024 * 1024;

/**
 * OPR.0.7.0.2: the entry ids of a fork's parent session file, read only to decide a tie with the fork header.
 * Absence from the result is a claim that the parent doesn't have the entry, so only a complete, valid file
 * answers: a regular file (checked on the opened handle, opened non-blocking so a FIFO or device can't stall the
 * runner), at most `limitBytes` actually read from that handle, a session header first, every line a whole
 * entry with an id, and no torn last line. Anything else is null (the tie stays unknown and is retried). Ids only.
 */
export async function readPiSessionEntryIds(
  path: string,
  limitBytes = PARENT_SESSION_READ_LIMIT_BYTES,
  /** Test seam only: called after the stat and after the read, to change the file at those points. */
  testHooks?: { afterStat?: () => void | Promise<void>; afterRead?: () => void | Promise<void> },
): Promise<ReadonlySet<string> | null> {
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > limitBytes) return null;
    await testHooks?.afterStat?.();
    // Complete only with evidence: the read reaches end of file (a read returns 0 bytes) before filling a buffer
    // one byte larger than the stat, it got exactly the stat's size, and the size is unchanged afterwards. A parent
    // that grew, shrank or is still being written answers nothing (the tie stays unknown and is read again later).
    const buffer = Buffer.alloc(stat.size + 1);
    let length = 0;
    let reachedEnd = false;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) { reachedEnd = true; break; }
      length += bytesRead;
    }
    if (!reachedEnd || length !== stat.size || length === 0) return null;
    await testHooks?.afterRead?.();
    if ((await handle.stat()).size !== length) return null;
    const text = buffer.subarray(0, length).toString("utf8");
    if (!text.endsWith("\n")) return null; // Pi ends every entry with a newline: a torn or partial write
    const lines = text.slice(0, -1).split("\n");
    const ids = new Set<string>();
    for (const [index, line] of lines.entries()) {
      const entry = JSON.parse(line) as unknown; // a malformed line throws: incomplete, so null
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return null;
      const { type, id } = entry as { type?: unknown; id?: unknown };
      if (index === 0) {
        if (type !== "session") return null;
        continue;
      }
      if (typeof id !== "string" || !id) return null;
      ids.add(id);
    }
    return ids;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

const SESSION_TAIL_CHUNK_BYTES = 64 * 1024;
/** #1275: largest trailing entry read locally to seed or recover a history cursor; larger lines return null. */
export const SESSION_TAIL_READ_LIMIT_BYTES = 8 * 1024 * 1024;

/**
 * #1275: read the `id` of the last complete non-header entry in a local Pi or OMP JSONL session file without
 * reading earlier history. Opens non-blocking and checks `isFile()` so a FIFO or device cannot stall the runner;
 * requires a trailing newline and an unchanged file size across the read so a torn or concurrent write answers null.
 */
export function readSessionTailEntryId(
  path: string,
  limitBytes = SESSION_TAIL_READ_LIMIT_BYTES,
  /** Test seam only: called after fstat and after reading the tail bytes, to mutate the file at those points. */
  testHooks?: { afterStat?: () => void; afterRead?: () => void },
): string | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0 || limitBytes <= 0) return null;
    const size = stat.size;
    testHooks?.afterStat?.();
    const floor = Math.max(0, size - limitBytes);
    const parts: Buffer[] = [];
    let cursor = size;
    let foundLineStart = false;
    while (cursor > floor) {
      const readStart = Math.max(floor, cursor - SESSION_TAIL_CHUNK_BYTES);
      const length = cursor - readStart;
      const chunk = Buffer.allocUnsafe(length);
      let offset = 0;
      while (offset < length) {
        const bytesRead = fs.readSync(fd, chunk, offset, length - offset, readStart + offset);
        if (bytesRead === 0) return null;
        offset += bytesRead;
      }
      if (cursor === size && chunk[length - 1] !== 0x0a) return null;
      const searchEnd = cursor === size ? length - 1 : length;
      const newline = chunk.subarray(0, searchEnd).lastIndexOf(0x0a);
      if (newline >= 0) {
        parts.push(chunk.subarray(newline + 1, searchEnd));
        foundLineStart = true;
        break;
      }
      parts.push(chunk.subarray(0, searchEnd));
      cursor = readStart;
    }
    if (!foundLineStart && floor > 0) return null;
    testHooks?.afterRead?.();
    if (fs.fstatSync(fd).size !== size) return null;
    const lineBytes = parts.length === 1 ? parts[0]! : Buffer.concat(parts.reverse());
    if (lineBytes.byteLength === 0) return null;
    const entry = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(lineBytes)) as unknown;
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return null;
    const { type, id } = entry as { type?: unknown; id?: unknown };
    if (type === "session" || typeof id !== "string" || !id) return null;
    return id;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* best-effort */ }
    }
  }
}

interface PiManagedEntry {
  frame: PiManagedRequest; acceptance?: Promise<void>; state: "accepting" | "queued" | "writing" | "submitted" | "terminal" | "unavailable";
  reports: Promise<unknown>; nativeAccepted?: boolean; terminalResult?: Record<string, unknown>; wakeOpened?: boolean; contaminated?: boolean; answer?: string[]; stopReason?: string;
  disposition?: string; preDispositionEvents?: boolean; nativeTerminal?: boolean; retryAnswerStart?: number;
  /** A wake between a `willRetry` end and Pi's retry, with that attempt's ownership to carry over. The retry
   *  correlation for other runtimes' attention is `retryOpeningPending`. */
  retryPending?: boolean; retryOwned?: boolean; retryTurnId?: string;
  /** The invocation that took the prompt. Core never lets it change; a retry's is `retryTurnId`. */
  acceptedTurnId?: string; nativeTurnId?: string;
}

export class RunnerCore {
  private compaction: PiRunnerState["compaction"];
  /** The last attempt-stamped record, kept beside `compaction` so a later
   *  automatic run cannot erase a requested attempt's result. */
  private requestedCompaction: PiRunnerState["requestedCompaction"];
  /** The attempt a `/openrig-compact <id>` input named, awaiting its compaction_start. */
  private pendingCompactAttemptId: string | null = null;
  /** Durable copy of that pending attempt: written before the compact RPC, so a
   *  restarted daemon reads the newest request as uncertain, not as an older run. */
  private pendingCompaction: PiRunnerState["pendingCompaction"];
  private readonly managed = new Map<string, PiManagedEntry>();
  private readonly managedQueue: PiManagedEntry[] = [];
  private readonly managedRpc = new Map<string, PiManagedEntry>();
  private managedWake: PiManagedEntry | null = null;
  private managedQuarantined = false;
  private pendingManagedStart = false;
  private readonly personPreflights = new Set<string>();
  private promptRevision = 0;
  private idleRevision = -1;
  private idleQuery: { id: string; revision: number } | null = null;
  private nativeQueueStateAvailable = false;
  private streaming = false;
  /** The child is gone; the status row says exited, never idle. */
  private paneExited = false;
  /** A failure is known and no new turn has started: the status row says error, not idle. */
  private paneError = false;
  /** A runtime-reported automatic retry is in flight; the row says retrying until it ends. */
  private paneRetrying = false;
  private nativeEpoch = 0;
  private nativeTurn: { id: string; accepted: string[]; owned: boolean } | null = null;
  private nativeTurnSequence = 0;
  private nativeTurnPosts: Promise<unknown> = Promise.resolve();
  private cancellationFence: string | null = null;
  private cancellation: { entry: PiManagedEntry; target: { runId: string; nativeTurnId: string }; submitted: boolean; acknowledged: boolean; ended: boolean; aborted: boolean; revision: number; pendingMessages?: number } | null = null;
  private nativeQueues: { steering: string[]; followUp: string[] } | null = null;
  private readonly epochSteers = new Set<string>();
  private readonly personSteers = new Set<string>();
  private readonly heldPersonPrompts: Record<string, unknown>[] = [];
  private readonly pendingNativeInputs = new Set<PiManagedEntry>();
  /** Pi runs this runner has opened, each posted as an accepted turn (contract section 4): the working beat names it. */
  private turn = 0;
  private sessionFile: string | undefined;
  private sessionId: string | undefined;
  private lastEntryId: string | undefined;
  private ready = false;
  private lastHeartbeatMs: number | null = null;
  /** When this runner last posted any activity payload, so the streaming beat spaces itself
   *  behind real events (a tool call is evidence enough; the beat covers the silent gaps). */
  private lastActivityPostMs: number | null = null;
  /** Hook event of the last activity this runner posted; null until it posts one. */
  private lastPostedHook: string | null = null;
  private assistantErrorShown = false;
  private started = false;
  /** OMP failures/approvals survive the turn until agent_start, except typed
   *  transient assistant failures, released only when agent_end completes. */
  private attention: "runtime_error" | "permission_prompt" | "transient_turn_error" | null = null;
  /** Whether the last activity posted is that attention. Later activity in
   *  the same turn (a tool call after a denied approval) replaces it. */
  private attentionIsLatest = false;
  /** WHICH SOURCE raised the current attention — an assistant failure, a
   *  refused input, or a get_state finding — because the subtype alone can't
   *  tell them apart (a refused steer and an untyped provider error both ask
   *  for runtime_error). A `willRetry` release or a retry-start clear may
   *  release only assistant-owned attention; input- and state-owned attention
   *  outrank it and pin the owner when raises are deduplicated. */
  private attentionOwner: "assistant" | "input" | "state" | null = null;
  /** True between this run's agent_end and the next agent_start/turn_start:
   *  Pi 0.87.1 emits the exhausted-retry summary AFTER agent_end, so the
   *  correlation must survive the run boundary on forks. */
  private runEnded = false;
  /** Set at a fork's auto_retry_start and consumed by the NEXT agent_start:
   *  the retry's opening is exactly one run-opening, so a later new user run
   *  is never mistaken for it (forks that omit agent_settled included). */
  private retryOpeningPending = false;
  /** True while the CURRENT run opened as an automatic retry's opening: the
   *  opening-block reset must not clear the retry's own correlation — only a
   *  genuinely new user run does. */
  private runOpenedAsRetry = false;
  // Native OMP retry summaries have no message/status. Correlate only within
  // the announced attempt, using the latest typed assistant failure's exact
  // diagnostic as an identity check, never as a transient-error classifier.
  private retryAttempt: number | null = null;
  private retryFailure: string | null = null;
  /** Set once the daemon confirms it persisted the resume token. */
  private identityPersisted = false;
  private identityInFlight = false;
  /** OPR.0.7.0.2: the session header boundary; null until it has been read (read again until it can be). */
  private usageBoundary: PiSessionBoundary | null = null;
  /** OPR.0.7.0.2 K4: the last credential observation, and each entry's provenance judged when first observed. */
  private lastCredentialEvidence: PiCredentialEvidence | null = null;
  /** Sticky for this process: what an observation showed Pi may have loaded (see credentialTaint). */
  private credentialTainted: string | null = null;
  private readonly chargeProvenance = new Map<string, ChargeProvenance>();
  /** OPR.0.7.0.2: a fork parent read is under way (at most one at a time). */
  private parentReadInFlight = false;
  /** OPR.0.7.0.2: the last get_entries batch reported, replayed when a parent read completes. */
  private latestUsageEntries: unknown[] = [];
  /** Entry ids the daemon has accepted with a known origin. Anything else is sent again on the next refresh;
   *  the daemon stores each (session, entry) once regardless. */
  private readonly postedUsageEntryIds = new Set<string>();
  /** #1275: OMP protocol v2. The limit offered while negotiating, then the decoder once OMP accepts. */
  private v2Limit: number | null = null;
  private frameDecoder: OmpFrameDecoder | null = null;
  /** #1275: true while the startup catch-up get_entries request is still awaiting a reply. */
  private catchUpPending = false;
  /** #1275: true when an unattributed oversized v2 drop happened while startup catch-up was in flight. */
  private catchUpSuspectedOversizedDrop = false;
  /** #1275: report startup restore replay loss at most once per launch. */
  private catchUpReplayLossReported = false;
  /** #1275: cursor sequence at which the startup catch-up request was dispatched. */
  private catchUpSentSeq = 0;
  /** #1275: true when the saved cursor was refused as unknown so refresh re-anchors instead of repeating it. */
  private unheldSavedCursor = false;
  /** #1275: true after an unanchored full get_entries failed for size so later turns do not repeat it. */
  private unanchoredFullReadOversized = false;
  /** #1275: monotonic ordering for concurrent turn-end refreshes and live event cursor updates. */
  private cursorSeq = 0;
  private liveCursorSeq = 0;
  private lastCursorAdvanceSeq = 0;
  private refreshSequence = 0;
  private lastSettledRefreshSeq = 0;
  private completedTurns = 0;
  private readonly pendingRefreshes = new Map<string, {
    id: string;
    seq: number;
    sentSeq: number;
    dispatchedTurn: number;
    requestSince: string | undefined;
    anchorId?: string;
    isRecovery?: boolean;
    suspectedOversizedDrop?: boolean;
    mayHaveBeenDropped?: boolean;
  }>();
  private readonly oversizedSinceIds = new Set<string>();
  private readonly rejectedSinceIds = new Set<string>();

  /** #5224, Pi only: what this launch did, for the final record. Kept in memory; input never waits on it. */
  private usedConversation = false;
  private unsureConversation = false;
  private readonly openInputs = new Set<string>();
  private inputSequence = 0;
  private stopping = false;

  constructor(
    private io: RunnerIo,
    private identity: { sessionName: string; nodeId?: string; launchId?: string; generation?: string; runId?: string },
    private opts: { catchUpSince?: string; runtime?: RunnerRuntime | string; usageFacts?: boolean; openRouterCharge?: boolean;
      /** The seat profile's configured model and effort, shown on the status row when known. */
      model?: string; thinking?: string;
      /** How the runner emphasises its own pane lines. */
      style?: PaneStyle;
      /** K4: the credential observation taken before Pi was spawned. */
      launchCredentialEvidence?: PiCredentialEvidence;
      /** The session file this launch resumes (--session). */
      requestedSessionFile?: string;
      origin?: "fresh" | "resume" | "fork" } = {},
  ) {
    // The durable cursor seeds from the carried-over value (FR-5) so this
    // instance's own sidecar writes never regress it to undefined before a
    // newer entry supersedes it.
    this.lastEntryId = opts.catchUpSince;
  }

  /** #5224: every command to Pi goes through here. An input gets an id of its own, so only its answer counts for it. */
  private sendRpc(command: Record<string, unknown>): void {
    if (this.runtime !== "pi" || ["get_state", "get_entries", "negotiate_protocol"].includes(command.type as string)) {
      this.io.sendRpc(command);
      return;
    }
    if (command.type === "extension_ui_response") {
      this.unsureConversation = true;
      this.io.sendRpc(command);
      return;
    }
    const id = typeof command.id === "string" ? command.id : `openrig-input-${++this.inputSequence}`;
    // An abort starts no conversation: its answer counts for nothing. A prompt it stops is an input of its own.
    if (command.type !== "abort") this.openInputs.add(id);
    this.io.sendRpc({ ...command, id });
  }

  /** #5224: a refusal of a named input started nothing; "handled" may have switched session, so it is never unused. */
  private noteInputAnswer(record: Record<string, unknown>): void {
    const named = typeof record.id === "string" && this.openInputs.delete(record.id);
    if (record.success === false || record.error != null) return;
    const data = record.data as { disposition?: unknown; agentInvoked?: unknown } | undefined;
    if (!named) {
      if (data?.disposition === "started" || data?.disposition === "queued") this.usedConversation = true;
      return;
    }
    if (data?.disposition === "handled" || data?.agentInvoked === false) this.unsureConversation = true;
    else this.usedConversation = true;
  }

  private get origin(): PiConversationOrigin {
    return this.opts.origin ?? (this.opts.requestedSessionFile ? "resume" : "fresh");
  }

  finalRecord(signal: string | null): PiFinalRecord {
    const used = this.origin !== "fresh" || this.usedConversation;
    const unsure = this.unsureConversation || this.openInputs.size > 0;
    return {
      launchId: this.identity.launchId ?? "",
      generation: this.identity.generation ?? null,
      origin: this.origin,
      outcome: used ? "used" : unsure ? "unknown" : "unused",
      signal,
      runnerPid: process.pid,
      at: this.io.now(),
    };
  }

  /** A stop has begun: nothing held or queued is sent any more. */
  beginStop(): void { this.stopping = true; }
  get isStopping(): boolean { return this.stopping; }
  /** Runner readiness is the sidecar's acknowledged get_state, not RPC transport ready. */
  isReady(): boolean { return this.ready; }
  /** A permanent reporting-authority refusal fences new managed dispatch, not person input or native work already in flight. */
  quarantineManagedChannel(): void {
    this.managedQuarantined = true;
    if (this.cancellation && !this.cancellation.submitted)
      this.rejectNativeCancellation(this.cancellation.entry, "runner_reporting_authority_lost");
  }

  nativeChannelCapabilities() { return { input: this.ready && !this.managedQuarantined, wake: this.ready && !this.managedQuarantined && this.nativeQueueStateAvailable && this.runtime === "pi", cancel: this.ready && !this.managedQuarantined && this.runtime === "pi" && !!this.io.withdrawNativeTurn }; }

  /** Install the local preparation fence; this method alone submits no native operation. */
  prepareNativeCancellation(target: { runId: string; nativeTurnId: string }): boolean {
    if (this.runtime !== "pi" || !this.ready || this.managedQuarantined || !this.nativeTurn
      || !this.nativeTurn.owned || target.runId !== this.identity.runId || target.nativeTurnId !== this.nativeTurn.id
      || this.cancellationFence && this.cancellationFence !== target.nativeTurnId) return false;
    this.cancellationFence = target.nativeTurnId;
    return true;
  }

  /** After withdrawal, retain E's fence if still live; release only a pre-submit mismatch. */
  recheckNativeCancellation(target: { runId: string; nativeTurnId: string }): boolean {
    if (target.runId !== this.identity.runId || this.cancellationFence !== target.nativeTurnId) return false;
    if (this.cancellation?.ended || this.nativeTurn?.id === target.nativeTurnId) return true;
    this.cancellationFence = null;
    this.pumpPersonPrompts(); this.pumpManaged();
    return false;
  }

  private reportNativeTurn(state: "opened" | "closed"): void {
    if (!this.nativeTurn || !this.identity.runId || !this.io.postRunner || this.runtime !== "pi") return;
    const body = { type: "turn", runId: this.identity.runId, sequence: ++this.nativeTurnSequence,
      nativeTurnId: this.nativeTurn.id, state, acceptedTurnIds: [...this.nativeTurn.accepted] };
    this.nativeTurnPosts = this.nativeTurnPosts.then(() => this.io.postRunner!(body)).catch(() => {});
  }

  private pumpPersonPrompts(): void {
    if (this.stopping || this.streaming || this.pendingManagedStart || !this.ready || this.cancellation?.submitted || this.cancellation?.ended) return;
    const command = this.heldPersonPrompts.shift();
    if (command) this.personPrompt(command.type === "follow_up" ? { type: "prompt", message: command.message, streamingBehavior: "steer" } : command);
  }

  private recoveryRequests = new Map<string, { sessionFile: string; finish: (reply: RunnerRecoveryReply) => void }>();

  /** A new get_state response and a new daemon acknowledgement, never cached readiness. No prompt is submitted. */
  verifyRecovery(sessionFile: string): Promise<RunnerRecoveryReply> {
    if (!this.ready || this.attention) return Promise.resolve({ ok: false, code: "runner_rpc_unavailable", detail: "The runner is not ready or still reports attention." });
    if (this.sessionFile !== sessionFile) return Promise.resolve({ ok: false, code: "runner_session_mismatch", detail: "The runner's session file differs from the recorded resume token." });
    if (this.recoveryRequests.size > 0) return Promise.resolve({ ok: false, code: "runner_rpc_unavailable", detail: "A recovery probe is already in progress; retry after it completes." });
    const id = `recovery-${randomUUID()}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => finish({ ok: false, code: "runner_rpc_unavailable", detail: "The RPC child or daemon did not answer the recovery probe in time." }), 4_000);
      const finish = (reply: RunnerRecoveryReply) => {
        if (!this.recoveryRequests.delete(id)) return;
        clearTimeout(timer); resolve(reply);
      };
      this.recoveryRequests.set(id, { sessionFile, finish });
      try { this.sendRpc({ type: "get_state", id }); }
      catch { finish({ ok: false, code: "runner_rpc_unavailable", detail: "The RPC child could not be reached." }); }
    });
  }

  private async finishRecovery(record: Record<string, unknown>, request: { sessionFile: string; finish: (reply: RunnerRecoveryReply) => void }): Promise<void> {
    if (record.success !== true || record.command !== "get_state") {
      request.finish({ ok: false, code: "runner_rpc_unavailable", detail: "The RPC child did not return a successful get_state response." }); return;
    }
    const data = record.data as { sessionFile?: unknown; sessionId?: unknown } | undefined;
    if (data?.sessionFile !== request.sessionFile || typeof data?.sessionId !== "string" || !data.sessionId) {
      request.finish({ ok: false, code: "runner_session_mismatch", detail: "The live RPC response does not identify the recorded session file." }); return;
    }
    const ack = await Promise.resolve(this.io.postActivity({
      eventFamily: "session_identity", sessionName: this.identity.sessionName, nodeId: this.identity.nodeId ?? null,
      ...(this.identity.runId ? { runId: this.identity.runId } : {}),
      runtime: this.runtime, generation: this.identity.generation ?? null, hookEvent: "SessionStart",
      sessionFile: data.sessionFile, sessionId: data.sessionId, occurredAt: this.io.now(),
    })).catch(() => null);
    if (!this.ready || this.attention || this.sessionFile !== request.sessionFile || ack?.tokenPersisted !== true) {
      request.finish({ ok: false, code: "runner_identity_unconfirmed", detail: "The daemon did not confirm this runner's current session identity." }); return;
    }
    request.finish({ ok: true, sessionFile: request.sessionFile, sessionId: data.sessionId });
  }

  /** Kick off identity capture. Called once pi's RPC stream is up; for OMP, with its `ready` frame. */
  start(ready?: Record<string, unknown>): void {
    // K4: the first credential observation, before Pi can make any request of this runner's.
    if (this.opts.openRouterCharge && this.runtime === "pi" && this.io.credentialEvidence) {
      // The production runner observes before it spawns Pi (launchCredentialEvidence), so Pi loads after it.
      this.lastCredentialEvidence = this.opts.launchCredentialEvidence ?? this.io.credentialEvidence();
      this.noteTaint(this.lastCredentialEvidence);
    }
    // OMP's start is driven by the transport `ready` frame and must run once;
    // Pi keeps main's unconditional start.
    if (this.runtime === "omp") {
      if (this.started) return;
      this.started = true;
      // #1275: v1 caps a stdout line at 1 MiB, so a longer history fails get_entries. When OMP advertises
      // protocol v2, negotiate it first: OMP runs commands in order, so the replies below can then arrive chunked.
      this.v2Limit = ready ? ompProtocolV2Limit(ready) : null;
      if (this.v2Limit !== null) this.sendRpc({ type: "negotiate_protocol", protocolVersion: 2, id: NEGOTIATE_ID });
    }
    this.sendRpc({ type: "get_state", id: GET_STATE_ID });
    this.unheldSavedCursor = false;
    this.unanchoredFullReadOversized = false;
    this.catchUpSuspectedOversizedDrop = false;
    this.catchUpReplayLossReported = false;
    this.oversizedSinceIds.clear();
    this.rejectedSinceIds.clear();
    if (this.opts.catchUpSince) {
      // Durable catch-up cursor (FR-5): replay session entries the previous
      // runner instance had not yet projected. Mirror-only; activity states
      // are live-only signals.
      this.catchUpPending = true;
      this.catchUpSentSeq = ++this.cursorSeq;
      this.sendRpc({ type: "get_entries", since: this.opts.catchUpSince, id: CATCH_UP_ID });
    }
    this.refreshPaneStatus();
  }

  /** One LF-delimited JSONL record from pi stdout. */
  handlePiLine(rawLine: string): void {
    // #1275: under OMP's protocol v2 no stdout line may exceed the 1 MiB physical frame (its LF included); a longer
    // one is refused before it is parsed. Its chunkId, if any, is read from the line's start only, so the rest of
    // its sequence isn't reported again.
    if (this.frameDecoder) {
      const bytes = Buffer.byteLength(rawLine, "utf8") + 1;
      if (bytes > OMP_MAX_FRAME_BYTES) {
        const chunkId = /^\{"type":"rpc_chunk","chunkId":"([^"\\]{1,128})"/.exec(rawLine.slice(0, 200))?.[1];
        this.reportDroppedFrame(this.frameDecoder.rejectLine(`a ${bytes}-byte line exceeds OMP's ${OMP_MAX_FRAME_BYTES}-byte frame limit`, chunkId));
        return;
      }
    }
    const line = rawLine.trim();
    if (!line) {
      // Ignored as before, but a blank line still interrupts a pending v2 sequence: OMP never writes one inside it.
      this.reportDroppedFrame(this.frameDecoder?.interrupt("a blank line"));
      return;
    }
    let record: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        // Not a frame: ignored as before, but it still interrupts a pending v2 sequence.
        this.reportDroppedFrame(this.frameDecoder?.interrupt(`a ${parsed === null ? "null" : Array.isArray(parsed) ? "array" : typeof parsed} line`));
        return;
      }
      record = parsed as Record<string, unknown>;
    } catch {
      this.reportDroppedFrame(this.frameDecoder?.interrupt("a non-JSON line"));
      // Non-JSON noise on pi stdout — mirror it verbatim so nothing hides.
      this.io.mirrorLine(line);
      return;
    }
    if (this.frameDecoder) {
      const result = this.frameDecoder.push(record);
      if ("dropped" in result) this.reportDroppedFrame(result.dropped);
      if (!("frame" in result)) return;
      record = result.frame;
    }

    if (record.type === "response") {
      this.handleResponse(record);
      return;
    }
    this.handleEvent(record);
  }

  /** A frame that can't be reassembled is lost, and said so. If it was a get_entries reply, the cursor stays where it was. */
  private reportDroppedFrame(reason: string | null | undefined): void {
    if (!reason) return;
    const catchUpWasPending = this.catchUpPending;
    const oversizedDrop = OVERSIZED_REASSEMBLY_DROP_RE.test(reason);
    if (oversizedDrop) {
      if (this.catchUpPending && this.opts.catchUpSince) {
        this.catchUpPending = false;
        this.catchUpSuspectedOversizedDrop = true;
      }
      for (const pending of this.pendingRefreshes.values()) {
        if (pending.seq <= this.lastSettledRefreshSeq) continue;
        pending.suspectedOversizedDrop = true;
      }
    } else {
      for (const pending of this.pendingRefreshes.values()) {
        if (pending.seq <= this.lastSettledRefreshSeq) continue;
        if (pending.requestSince === undefined) pending.mayHaveBeenDropped = true;
      }
    }
    this.diag(`[omp-runner] ERROR rpc frame: ${reason}; the chunked frame was dropped`);
    if (oversizedDrop && catchUpWasPending && !this.catchUpReplayLossReported) {
      this.catchUpReplayLossReported = true;
      this.diag("[omp-runner] Startup restore replay was in flight when an oversized chunked frame was dropped; missed restore history may have been lost, and later cursor refreshes will not replay it.");
    }
  }

  private get runtime(): string { return this.opts.runtime ?? "pi"; }

  async acceptRunnerRequest(frame: PiManagedRequest): Promise<void> {
    if (!this.ready || this.runtime !== "pi" && frame.kind !== "input" || !this.io.postRunner || frame.version !== 1 || frame.runId !== this.identity.runId
      || !Number.isSafeInteger(frame.sequence) || frame.sequence < 1 || typeof frame.requestId !== "string"
      || !["input", "wake", "cancel"].includes(frame.kind)
      || (frame.kind === "cancel" ? !frame.payload?.target || frame.payload.target.runId !== frame.runId || typeof frame.payload.target.nativeTurnId !== "string"
        : typeof (frame.kind === "wake" ? frame.payload?.question : frame.payload?.text) !== "string")) return;
    frame = { version: 1, runId: frame.runId, requestId: frame.requestId, sequence: frame.sequence, kind: frame.kind,
      payload: frame.kind === "cancel" ? { target: { ...frame.payload.target! } } : frame.kind === "wake" ? { question: frame.payload.question! } : { text: frame.payload.text! } };
    if ([...this.managed.values()].some(entry => entry.frame.sequence === frame.sequence && entry.frame.requestId !== frame.requestId)) throw new Error("Conflicting native sequence");
    const old = this.managed.get(frame.requestId);
    if (old) {
      if (JSON.stringify(old.frame) !== JSON.stringify(frame)) throw new Error("Conflicting native request identity");
      await old.acceptance; return;
    }
    const entry: PiManagedEntry = { frame, state: "accepting", reports: Promise.resolve() };
    this.managed.set(frame.requestId, entry);
    const named = frame.kind === "cancel" ? frame.payload.target! : null;
    const prepared = named && !this.cancellation && this.prepareNativeCancellation(named);
    const operation = prepared ? { entry, target: named!, submitted: false, acknowledged: false, ended: false, aborted: false, revision: this.promptRevision } : null;
    if (operation) this.cancellation = operation;
    entry.acceptance = (async () => {
      const accepted = await this.io.postRunner!({ type: "ack", runId: frame.runId, requestId: frame.requestId, sequence: frame.sequence, state: "accepted" });
      if (!accepted) {
        entry.state = "unavailable";
        if (operation && this.cancellation === operation && !operation.submitted && !operation.ended) {
          this.cancellation = null;
          if (this.cancellationFence === operation.target.nativeTurnId) this.cancellationFence = null;
          this.pumpPersonPrompts();
        }
        this.pumpManaged(); return;
      }
      if (operation && this.cancellation !== operation) return;
      if (named) {
        entry.state = "queued";
        if (!prepared) {
          if (this.cancellation) this.rejectNativeCancellation(entry, "cancellation_in_progress");
          else if (this.nativeTurn && this.nativeTurn.id !== named.nativeTurnId) {
            entry.state = "terminal"; this.reportManaged(entry, "result", { kind: "cancel", outcome: "not-this-turn", confirmed: false });
          } else this.rejectNativeCancellation(entry, "native_turn_ownership_unknown");
        }
        else void this.performNativeCancellation(operation!).catch(() => {
          if (this.cancellation === operation && !operation!.submitted) this.rejectNativeCancellation(entry, "preparation_failed");
        });
        return;
      }
      entry.state = "queued"; this.managedQueue.push(entry); this.managedQueue.sort((a, b) => a.frame.sequence - b.frame.sequence); this.pumpManaged();
    })();
    await entry.acceptance;
  }

  private reportManaged(entry: PiManagedEntry, type: "submitted" | "result" | "rejected", result?: Record<string, unknown>): void {
    const f = entry.frame;
    if (type !== "submitted" && result) entry.terminalResult = result;
    entry.reports = entry.reports.then(async () => {
      await entry.acceptance;
      if (entry.state === "unavailable") return;
      return this.io.postRunner?.({ type, runId: f.runId, requestId: f.requestId, sequence: f.sequence,
      ...(entry.nativeTurnId ? { nativeTurnId: entry.nativeTurnId } : {}),
      ...(entry.acceptedTurnId ? { acceptedTurnId: entry.acceptedTurnId } : {}), ...(result ? { result } : {}) });
    }).catch(() => {});
  }

  private async performNativeCancellation(operation: NonNullable<RunnerCore["cancellation"]>): Promise<void> {
    const { entry, target } = operation;
    if (this.cancellation !== operation || operation.ended) return;
    if (!this.io.withdrawNativeTurn) { this.finishNativeCancellation("not-supported"); return; }
    for (;;) {
      if (this.cancellation !== operation || operation.ended) return;
      const withdrawal = await this.io.withdrawNativeTurn({ type: "cancel-prepare", runId: entry.frame.runId, requestId: entry.frame.requestId, sequence: entry.frame.sequence });
      if (this.cancellation !== operation || operation.ended) return;
      if (!withdrawal) { this.rejectNativeCancellation(entry, "preparation_failed"); return; }
      if (operation.revision !== this.promptRevision) { this.rejectNativeCancellation(entry, "person_input_after_preparation"); return; }
      if (!this.nativeTurn || this.nativeTurn.id !== target.nativeTurnId || withdrawal.notThisTurn) { this.finishNativeCancellation("not-this-turn"); return; }
      if (withdrawal?.confirmed) break;
      if (!this.ready || this.cancellation !== operation) return;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    if (!this.ready || this.nativeTurn?.id !== target.nativeTurnId) { this.finishNativeCancellation("not-this-turn"); return; }
    if (!this.nativeTurn.owned || this.managedQuarantined || !this.ownsNativeCancellationQueue()) {
      this.rejectNativeCancellation(entry, "native_queue_ownership_unknown"); return;
    }
    // The state reply is correlated to this captured preparation. E is rechecked again after the await.
    this.sendRpc({ type: "get_state", id: `openrig-cancel-preflight-${entry.frame.requestId}` });
  }

  private ownsNativeCancellationQueue(pending?: number): boolean {
    if (this.nativeQueues && (this.nativeQueues.followUp.length > 0 || this.nativeQueues.steering.some(text => this.personSteers.has(text) || !this.epochSteers.has(text)))) return false;
    if (pending === undefined) return true;
    if (!Number.isSafeInteger(pending) || pending < 0) return false;
    return pending === 0 ? !this.nativeQueues || this.nativeQueues.steering.length === 0
      : !!this.nativeQueues && this.nativeQueues.steering.length === pending;
  }

  /** Only this local owner can establish that no native cancel was written. */
  private rejectNativeCancellation(entry: PiManagedEntry, reason: string): void {
    if (this.cancellation?.entry === entry) {
      if (this.cancellation.submitted || this.cancellation.ended) return;
      this.cancellation = null; this.cancellationFence = null;
    }
    entry.state = "terminal";
    this.diag(`Cancellation ${JSON.stringify(entry.frame.requestId)} was not applied (${reason}); withdrawn approvals stay withdrawn. Person input remains available.`);
    this.reportManaged(entry, "rejected", { kind: "cancel", reason, applied: false });
    this.pumpPersonPrompts(); this.pumpManaged();
  }

  private finishNativeCancellation(outcome: "cancelled" | "requested" | "not-this-turn" | "not-supported", detail?: string): void {
    const operation = this.cancellation; if (!operation) return;
    const unavailable = operation.entry.state === "unavailable";
    if (!unavailable) operation.entry.state = "terminal";
    const words = this.nativeQueues ? [...this.nativeQueues.steering, ...this.nativeQueues.followUp] : [];
    const inputRequestIds: string[] = []; let unmatchedCount = this.nativeQueues ? 0 : operation.pendingMessages ?? 0;
    for (const text of words) {
      const matches = [...this.managed.values()].filter(entry => entry.frame.kind === "input" && entry.nativeTurnId === operation.target.nativeTurnId && entry.frame.payload.text === text);
      if (matches.length === 1 && matches[0]!.frame.requestId.length > 0 && matches[0]!.frame.requestId.length <= 1024 && inputRequestIds.length < 100 && !inputRequestIds.includes(matches[0]!.frame.requestId)) inputRequestIds.push(matches[0]!.frame.requestId);
      else unmatchedCount++;
    }
    if (!unavailable) this.reportManaged(operation.entry, "result", { kind: "cancel", outcome, confirmed: outcome === "cancelled", operationAccepted: operation.acknowledged, ...(detail ? { detail } : {}),
      ...(operation.submitted && (words.length || unmatchedCount) ? { continuation: { inputRequestIds, pendingRequestIds: this.managedQueue.map(entry => entry.frame.requestId).filter(id => id.length > 0 && id.length <= 1024).slice(0, 100), unmatchedCount } } : {}) });
    this.cancellation = null; this.cancellationFence = null;
    this.pumpPersonPrompts(); this.pumpManaged();
  }

  private finishEndedNativeCancellation(settled = false): void {
    const operation = this.cancellation;
    if (!operation?.ended || !settled) return;
    if (!operation.submitted) { this.finishNativeCancellation("not-this-turn"); return; }
    const queueEmpty = operation.pendingMessages === 0 && (!this.nativeQueues
      || this.nativeQueues.steering.length === 0 && this.nativeQueues.followUp.length === 0);
    const confirmed = operation.aborted && queueEmpty && operation.revision === this.promptRevision;
    this.finishNativeCancellation(confirmed ? "cancelled" : "requested", confirmed ? undefined : "native_end_without_cancellation_proof");
  }

  private pumpManaged(): void {
    if (this.stopping || !this.ready || this.cancellationFence || this.managedQuarantined || this.managedWake || this.runtime === "pi" && this.pendingManagedStart && !this.streaming) return;
    const entry = this.managedQueue[0];
    if (!entry || this.personPreflights.size || [...this.managed.values()].some(prior => prior.state === "accepting" && prior.frame.sequence < entry.frame.sequence)
      || entry.frame.kind === "wake" && (this.streaming || this.pendingManagedStart)) return;
    if (entry.frame.kind === "wake" && this.idleRevision !== this.promptRevision) {
      if (!this.idleQuery) {
        this.idleQuery = { id: `openrig-native-idle-${this.promptRevision}`, revision: this.promptRevision };
        this.sendRpc({ type: "get_state", id: this.idleQuery.id });
      }
      return;
    }
    this.promptRevision += 1;
    this.managedQueue.shift(); entry.state = "writing";
    if (entry.frame.kind === "wake") { this.managedWake = entry; entry.answer = []; }
    if (this.runtime === "pi" && !this.streaming) this.pendingManagedStart = true;
    const id = `openrig-native-${entry.frame.requestId}`;
    this.managedRpc.set(id, entry);
    if (this.runtime === "pi" && this.streaming && entry.frame.kind === "input") this.epochSteers.add(entry.frame.payload.text!);
    this.sendRpc({ id, type: "prompt", message: entry.frame.kind === "wake" ? entry.frame.payload.question! : entry.frame.payload.text!, streamingBehavior: "steer" });
    this.acceptIntoOpenRun();
    if (this.runtime === "pi") {
      if (this.nativeTurn) { entry.nativeTurnId = this.nativeTurn.id; entry.acceptedTurnId = String(this.turn); }
      else this.pendingNativeInputs.add(entry);
    }
    // Ordinary busy messages may steer; the next queued wake waits for agent_end, not this RPC response.
    this.pumpManaged();
  }

  private finishManagedWake(entry: PiManagedEntry, forced?: "unknown" | "failed"): void {
    // Pi reports started before agent.prompt, but awaits extension handlers before handled.
    // Events before that authoritative disposition cannot establish this invocation's ownership.
    if (!forced && entry.disposition === undefined) return;
    const ownershipUnknown = !["started", "handled"].includes(entry.disposition ?? "") || entry.preDispositionEvents === true;
    if (ownershipUnknown) this.managedQuarantined = true;
    const completion = ownershipUnknown || forced && !entry.nativeAccepted ? "unknown" : forced ?? (entry.contaminated || !entry.wakeOpened ? "unknown"
      : entry.stopReason === "stop" && entry.answer?.slice(entry.retryAnswerStart).some(text => text.length > 0) ? "completed" : entry.stopReason === "aborted" ? "interrupted" : entry.stopReason === "error" ? "failed" : "unknown");
    entry.state = "terminal";
    const answeringTurnId = entry.retryTurnId ?? entry.nativeTurnId;
    entry.terminalResult = { kind: "wake", ...(answeringTurnId ? { nativeTurnId: answeringTurnId } : {}),
      completion, answer: completion === "completed" ? entry.answer?.join("\n") ?? "" : null,
      ...(ownershipUnknown ? { ownershipUnknown: true } : {}),
      ...(forced && !entry.nativeAccepted ? { submissionUnknown: true } : {}) };
    if (entry.nativeAccepted || forced) this.reportManaged(entry, "result", entry.terminalResult);
    if (this.managedWake === entry) this.managedWake = null;
  }

  private personPrompt(command: Record<string, unknown>): void {
    if (this.runtime !== "pi" || !this.io.postRunner) { this.sendRpc(command); return; }
    if (this.cancellation?.submitted || this.cancellation?.ended || command.type === "follow_up" && (this.streaming || this.pendingManagedStart)) {
      this.heldPersonPrompts.push(command); return;
    }
    const id = `openrig-person-${++this.promptRevision}`;
    this.personPreflights.add(id);
    if (!this.streaming) this.pendingManagedStart = true;
    if (this.streaming && typeof command.message === "string") this.personSteers.add(command.message);
    this.sendRpc({ ...command, id });
    this.acceptIntoOpenRun();
  }

  /** One aggregated paste block from pane stdin. */
  handleUserBlock(block: string): void {
    if (this.cancellation && !this.cancellation.submitted && !this.cancellation.ended) this.rejectNativeCancellation(this.cancellation.entry, "person_input_after_preparation");
    const compact = /^\/openrig-compact ([\w-]+)$/.exec(block);
    if (this.runtime === "pi" && compact) {
      const attemptId = compact[1]!;
      if (this.pendingCompactAttemptId || (this.compaction?.startedAt && !this.compaction.endedAt)) {
        this.diag("[pi-runner] compact already in progress; request not sent");
        return;
      }
      this.pendingCompactAttemptId = attemptId;
      this.pendingCompaction = { attemptId, requestedAt: this.io.now() };
      // Persist the request before the RPC leaves: the id survives a daemon
      // restart, so the newest attempt reads uncertain, never an older result.
      this.writeSidecar({});
      this.sendRpc({ type: "compact", id: COMPACT_ID + attemptId });
      return;
    }
    if (this.managedWake) this.managedWake.contaminated = true;
    if (block === "/abort") {
      this.sendRpc({ type: "abort" });
      this.diag("[pi-runner] abort sent");
      return;
    }
    if (block.startsWith("/followup ")) {
      const message = block.slice("/followup ".length);
      this.personPrompt({ type: "follow_up", message });
      this.io.mirrorLine(`${this.style.commit("you (follow-up) ▸")} ${message}`);
      if (this.runtime !== "pi" || !this.io.postRunner) this.acceptIntoOpenRun();
      return;
    }
    // The runtime decides, not the runner: with streamingBehavior "steer", Pi and OMP run the prompt when idle and,
    // while busy, queue it as a steer, delivered after the current turn's tool calls and before the next model call.
    // The runner's `streaming` starts only at agent_start, so it can't tell when a turn is about to start (#1932) or
    // when a prompt was consumed locally and started none. It labels the mirror line only.
    this.personPrompt({ type: "prompt", message: block, streamingBehavior: "steer" });
    this.io.mirrorLine(this.streaming ? `${this.style.commit("you (steer) ▸")} ${block}` : `${this.style.commit("you ▸")} ${block}`);
    if (this.runtime !== "pi" || !this.io.postRunner) this.acceptIntoOpenRun();
  }

  /** A working beat counts only for the latest accepted turn, and each prompt the runner gives the agent is accepted with
   *  its own number (contract section 4). One sent while a Pi run is open is posted as it's sent, and the run's end
   *  closes it. One sent while idle is posted when its run opens (handleEvent), so a prompt Pi handles without a run opens
   *  no turn. */
  private acceptIntoOpenRun(): void {
    if (this.runtime === "omp" || !this.streaming) return;
    this.turn += 1;
    if (this.nativeTurn) { this.nativeTurn.accepted.push(String(this.turn)); this.reportNativeTurn("opened"); }
    // A newly accepted prompt is a new user run: any retry correlation (and
    // its pending opening mark) ended with the previous run.
    this.retryAttempt = null;
    this.retryFailure = null;
    this.retryOpeningPending = false;
    this.io.postActivity(this.activityPayload("UserPromptSubmit", "accepted", { turnId: String(this.turn) }));
  }

  private readonly turnResults = new PiTurnResults();
  private readonly turnResultReporterId = randomUUID();
  private turnResultSequence = 0;
  private readonly pendingTurnResults: Record<string, unknown>[] = [];
  private postingTurnResults = false;

  /** The saved entries the last get_entries reply returned — the source the ending assistant message's entry
   *  id is resolved from. Pi's RPC events carry no entry id, so this refresh after every agent_end is the
   *  only place the just-persisted ending message can be seen. */
  private savedEntries: unknown[] = [];
  /** A terminal turn result waiting for its saved-entry id: posted when a get_entries reply names the entry,
   *  or without an id once nothing more can name it (a later marker, a process exit, or the wait below). */
  private heldTurnResult: { result: TurnResult; at: string } | null = null;
  private heldTurnResultAtMs: number | null = null;

  /** The saved entry id of the ending assistant message, matched by the message's own `timestamp` — an EXACT
   *  field match against the saved entries' `message.timestamp` (the same approach the OMP extension's
   *  endingAssistantEntryId uses). The RPC event names no id, and a nearby observation time is never
   *  evidence: only the message's own field is. No match means no id — an older turn's entry is never attached. */
  private resolveTurnEntryId(endingTimestamp: string | number | null): string | null {
    if (endingTimestamp === null) return null;
    for (let index = this.savedEntries.length - 1; index >= 0; index -= 1) {
      const entry = this.savedEntries[index];
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
      const { type, id, message } = entry as { type?: unknown; id?: unknown; message?: unknown };
      if (type !== "message" || message === null || typeof message !== "object" || Array.isArray(message)) continue;
      const { role, timestamp } = message as { role?: unknown; timestamp?: unknown };
      if (role !== "assistant" || timestamp !== endingTimestamp) continue;
      return typeof id === "string" && id ? id : null;
    }
    return null;
  }

  /** Post a turn result, resolving the ending assistant message's entry id from the saved entries. A retry or
   *  a process exit posts at once (the daemon needs the retry state now, and a dead child answers no refresh);
   *  any other terminal result whose ending message carries a timestamp is held until a get_entries reply
   *  names its entry. A message with no timestamp, or none that matches, posts with no id — explicitly, never
   *  an older turn's. */
  private postTurnResult(result: TurnResult | null, immediate = false): void {
    if (!result || !this.identity.generation) return;
    const entryId = this.resolveTurnEntryId(result.endingTimestamp);
    if (entryId || immediate || result.marker === "retry" || result.endingTimestamp === null) {
      this.flushHeldTurnResult();
      this.queueTurnResult(result.marker, entryId);
      return;
    }
    this.flushHeldTurnResult();
    this.heldTurnResult = { result, at: this.io.now() };
    this.heldTurnResultAtMs = Date.parse(this.io.now());
  }

  /** Post the held terminal result now, with its entry id if the saved entries name it by now. */
  private flushHeldTurnResult(): void {
    const held = this.heldTurnResult;
    if (!held) return;
    this.heldTurnResult = null;
    this.heldTurnResultAtMs = null;
    this.queueTurnResult(held.result.marker, this.resolveTurnEntryId(held.result.endingTimestamp), held.at);
  }

  /** A get_entries reply arrived: post the held result if it names the ending message's saved entry. A reply
   *  without the entry keeps the hold — the message may not be persisted yet — bounded by the flush triggers. */
  private settleHeldTurnResult(): void {
    const held = this.heldTurnResult;
    if (!held) return;
    const entryId = this.resolveTurnEntryId(held.result.endingTimestamp);
    if (entryId) {
      this.heldTurnResult = null;
      this.heldTurnResultAtMs = null;
      this.queueTurnResult(held.result.marker, entryId, held.at);
    }
  }

  private queueTurnResult(marker: TurnMarker, entryId: string | null, occurredAt?: string): void {
    if (this.pendingTurnResults.length >= MAX_PENDING_TURN_RESULTS) {
      this.diag(`[${this.runtime}-runner] turn-result backlog full; could not retain a new ${marker} report`);
      void this.retryTurnResults();
      return;
    }
    this.pendingTurnResults.push({ eventFamily: "turn_result", turnMarker: marker, sequence: ++this.turnResultSequence,
      sessionName: this.identity.sessionName, nodeId: this.identity.nodeId ?? null,
      generation: this.identity.generation, runtime: this.runtime, occurredAt: occurredAt ?? this.io.now(),
      ...(entryId ? { turnEntryId: entryId } : {}),
      ...(this.identity.runId ? { runId: this.identity.runId } : { reporterId: this.turnResultReporterId }) });
    void this.retryTurnResults();
  }

  private async retryTurnResults(): Promise<void> {
    if (this.postingTurnResults || this.pendingTurnResults.length === 0) return;
    this.postingTurnResults = true;
    try {
      // The daemon cannot insert an older sequence after a newer one. Keep the
      // original payload at the head until acknowledged, including lost replies.
      while (this.pendingTurnResults[0]) {
        const report = this.pendingTurnResults[0];
        const ack = await Promise.resolve(this.io.postActivity(report)).catch(() => null);
        if (ack?.ok !== true) {
          const refusal = ack?.turnResultRefusal;
          if (!refusal || typeof refusal !== "object" || !("status" in refusal) || !("code" in refusal)) return;
          this.diag(`[${this.runtime}-runner] turn-result report refused (${refusal.status}, ${refusal.code}); dropping sequence ${report.sequence}`);
        }
        this.pendingTurnResults.shift();
      }
    } finally {
      this.postingTurnResults = false;
    }
  }

  /** Child process exit — honest, loud, durable. */
  handlePiExit(code: number | null, options: { deferSidecar?: boolean } = {}): void {
    this.ready = false;
    for (const request of this.recoveryRequests.values()) request.finish({ ok: false, code: "runner_rpc_unavailable", detail: "The RPC child exited during recovery verification." });
    this.paneExited = true;
    if (this.cancellation) this.finishNativeCancellation(this.cancellation.submitted ? "requested" : "not-this-turn", "native_process_exited");
    if (this.managedWake) this.finishManagedWake(this.managedWake, "failed");
    this.reportDroppedFrame(this.frameDecoder?.incomplete());
    this.io.mirrorLine(`[${this.runtime}-runner] EXITED ${this.runtime} exited (code ${code ?? "unknown"})`);
    if (!options.deferSidecar) this.writeSidecar({ exited: { code, at: this.io.now() } });
    this.postTurnResult(this.turnResults.exited(code), true);
    this.io.postActivity(this.activityPayload("Stop", `${this.runtime}_exited`));
    this.refreshPaneStatus();
  }

  private handleResponse(record: Record<string, unknown>): void {
    if (this.runtime === "pi") this.noteInputAnswer(record);
    const recovery = typeof record.id === "string" ? this.recoveryRequests.get(record.id) : undefined;
    if (recovery) {
      void this.finishRecovery(record, recovery).catch(() => recovery.finish({ ok: false, code: "runner_identity_unconfirmed", detail: "Session identity could not be confirmed." }));
      return;
    }
    const cancellation = this.cancellation;
    if (cancellation && !cancellation.submitted && record.id === `openrig-cancel-preflight-${cancellation.entry.frame.requestId}`) {
      if (cancellation.ended) return;
      const state = record.data as { isStreaming?: boolean; pendingMessageCount?: number } | undefined;
      if (!this.ready || this.nativeTurn?.id !== cancellation.target.nativeTurnId || state?.isStreaming === false) {
        this.finishNativeCancellation("not-this-turn"); return;
      }
      if (cancellation.revision !== this.promptRevision) { this.rejectNativeCancellation(cancellation.entry, "person_input_after_preparation"); return; }
      if (record.success !== true || state?.isStreaming !== true || typeof state.pendingMessageCount !== "number"
        || !this.nativeTurn.owned || this.managedQuarantined || !this.ownsNativeCancellationQueue(state.pendingMessageCount)) {
        this.rejectNativeCancellation(cancellation.entry, "native_queue_ownership_unknown"); return;
      }
      cancellation.pendingMessages = state.pendingMessageCount;
      cancellation.submitted = true; cancellation.entry.state = "submitted";
      this.sendRpc({ type: "abort", id: `openrig-cancel-${cancellation.entry.frame.requestId}` });
      this.reportManaged(cancellation.entry, "submitted", { kind: "cancel", outcome: "requested", confirmed: false, operationAccepted: false });
      this.diag(`Cancellation ${JSON.stringify(cancellation.entry.frame.requestId)} for ${JSON.stringify(cancellation.target.nativeTurnId)} is requested, not confirmed. Managed inputs ${JSON.stringify(this.managedQueue.map(entry => entry.frame.requestId))} remain recorded for ${this.identity.sessionName}. Inspect rig seat status ${this.identity.sessionName} --json. The named invocation settling releases the cancellation hold; a wake still waits for native idle and an empty queue. Continue with a new plain prompt in this pane, without resending retained words. This is distinct from /abort or stopping the seat; continuation is not cancellation proof and never restores withdrawn approvals. Person's /abort remains available, or explicitly choose rig seat stop ${this.identity.sessionName} --reason <reason>. Nothing restarts or replays automatically.`);
      return;
    }
    if (cancellation && record.id === `openrig-cancel-${cancellation.entry.frame.requestId}`) {
      if (record.success === true) cancellation.acknowledged = true;
      return;
    }

    if (this.idleQuery && record.id === this.idleQuery.id) {
      const query = this.idleQuery; this.idleQuery = null;
      const data = record.data as { isStreaming?: boolean; pendingMessageCount?: number } | undefined;
      if (record.success === true && data?.isStreaming === false && data.pendingMessageCount === 0 && query.revision === this.promptRevision) {
        this.idleRevision = query.revision; this.pumpManaged();
      } else if (record.success === true && typeof data?.isStreaming === "boolean" && Number.isSafeInteger(data.pendingMessageCount) && Number(data.pendingMessageCount) >= 0) {
        setTimeout(() => this.pumpManaged(), 250).unref();
      } else {
        const next = this.managedQueue.shift();
        if (next) { next.state = "terminal"; this.reportManaged(next, "rejected", { kind: next.frame.kind, reason: "native_idle_state_unavailable" }); }
        this.pumpManaged();
      }
      return;
    }
    if (typeof record.id === "string" && this.personPreflights.delete(record.id)) {
      if (record.success !== true || (record.data as { disposition?: string } | undefined)?.disposition === "handled") this.pendingManagedStart = false;
      this.pumpPersonPrompts(); this.pumpManaged();
      if (record.success !== false && record.error == null) return;
    }
    const managed = typeof record.id === "string" ? this.managedRpc.get(record.id) : undefined;
    if (managed) {
      this.managedRpc.delete(String(record.id));
      if (record.success === true) {
        managed.nativeAccepted = true; managed.state = "submitted"; this.reportManaged(managed, "submitted");
        const inputData = record.data as { disposition?: unknown; agentInvoked?: boolean } | undefined;
        if (managed.frame.kind === "wake") {
          const disposition = inputData?.disposition;
          managed.disposition = typeof disposition === "string" ? disposition : "unknown";
          if (!["started", "handled"].includes(managed.disposition) || managed.preDispositionEvents) this.managedQuarantined = true;
          if (managed.nativeTerminal || managed.disposition !== "started" && !this.streaming) this.finishManagedWake(managed);
          else if (managed.terminalResult) this.reportManaged(managed, "result", managed.terminalResult);
          if (this.managedWake !== managed && !this.streaming) { this.pendingManagedStart = false; this.pumpPersonPrompts(); this.pumpManaged(); }
        } else if (this.runtime !== "pi") {
          // Input acceptance needs the correlated RPC response, not an invented native invocation.
          managed.state = "terminal"; this.reportManaged(managed, "result", { kind: "input", accepted: true });
        } else {
          managed.disposition = inputData?.agentInvoked === false ? "handled" : typeof inputData?.disposition === "string" ? inputData.disposition : "unknown";
          if (managed.disposition === "handled") {
            this.pendingNativeInputs.delete(managed);
            delete managed.nativeTurnId; delete managed.acceptedTurnId;
            if (!this.streaming) this.pendingManagedStart = false;
          }
          // A started prompt's acknowledgement precedes agent_start. Wait for that actual scope before
          // committing its immutable terminal receipt; a handled local command has no native epoch.
          if (managed.disposition !== "started" || managed.nativeTurnId) {
            managed.state = "terminal"; this.reportManaged(managed, "result", { kind: "input", accepted: true });
          }
          if (managed.disposition === "handled") { this.pumpPersonPrompts(); this.pumpManaged(); }
        }
      } else {
        this.pendingNativeInputs.delete(managed);
        managed.state = "terminal"; this.pendingManagedStart = false;
        this.reportManaged(managed, "rejected", { kind: managed.frame.kind, reason: "native_prompt_rejected" });
        if (this.managedWake === managed) this.managedWake = null;
        this.pumpPersonPrompts(); this.pumpManaged();
      }
      return;
    }
    if (record.id === NEGOTIATE_ID && this.v2Limit !== null) {
      if (record.success === true) {
        this.frameDecoder = new OmpFrameDecoder(this.v2Limit);
      } else {
        // Advertised but refused: v1 as before, so a reply over 1 MiB still fails, visibly.
        const detail = typeof record.error === "string" ? record.error : "refused";
        this.diag(`[omp-runner] RPC protocol v2 not negotiated (${detail}); replies over 1 MiB will fail`);
      }
      return;
    }
    if (this.runtime === "pi" && record.success === true && record.error == null
      && typeof record.id === "string" && record.id.startsWith(COMPACT_ID)) {
      const attemptId = record.id.slice(COMPACT_ID.length);
      if (this.pendingCompactAttemptId === attemptId) this.pendingCompactAttemptId = null;
      if (this.pendingCompaction?.attemptId === attemptId) this.pendingCompaction = undefined;
      this.writeSidecar({});
      return;
    }
    if (record.success === false || record.error != null) {
      const detail = typeof record.error === "string" ? record.error : "request failed";
      const code = typeof record.code === "string" ? record.code : undefined;
      const message = detail + (this.runtime === "pi" ? piCredentialHint(detail) : "");
      const compactId = this.runtime === "pi" && typeof record.id === "string" && record.id.startsWith(COMPACT_ID)
        ? record.id : null;
      if (compactId) {
        const attemptId = compactId.slice(COMPACT_ID.length);
        const unsupported = /unknown command|unsupported|not supported/i.test(detail);
        this.io.mirrorLine(`[pi-runner] ERROR rpc compact${unsupported ? " unsupported" : " failed"}: ${message}`);
        // A failure with no start replaces any older record: this attempt is the answer.
        const prior = this.compaction?.attemptId === attemptId ? this.compaction : undefined;
        const wasPending = this.pendingCompactAttemptId === attemptId;
        if (this.pendingCompactAttemptId === attemptId) this.pendingCompactAttemptId = null;
        if (this.pendingCompaction?.attemptId === attemptId) this.pendingCompaction = undefined;
        const failed = { attemptId, reason: prior?.reason ?? "manual",
          ...(prior?.requestId ? { requestId: prior.requestId } : {}),
          ...(prior?.startedAt ? { startedAt: prior.startedAt } : {}),
          endedAt: prior?.endedAt ?? this.io.now(), errorMessage: detail };
        if (wasPending || !this.compaction?.attemptId || this.compaction.attemptId === attemptId) this.compaction = failed;
        if (wasPending || !this.requestedCompaction || this.requestedCompaction.attemptId === attemptId) this.requestedCompaction = failed;
        this.writeSidecar({});
        return;
      }
      if (record.id === GET_STATE_ID) {
        this.ready = false;
        this.paneError = true;
        this.writeSidecar({});
        this.diag(this.runtime === "omp" ? `[omp-runner] ERROR rpc get_state: ${message}` : `${PI_RUNNER_ERROR_MARKER} rpc: ${message}`);
        this.refreshPaneStatus();
        // OMP cannot provide a resume token without get_state; stop it so the
        // launch fails now instead of waiting out readiness.
        if (this.runtime === "omp") this.io.stopChild?.();
        return;
      }
      if (record.id === CATCH_UP_ID) {
        this.catchUpPending = false;
        this.catchUpSuspectedOversizedDrop = false;
        const oversized = OVERSIZED_RESTORE_ERROR_RE.test(detail);
        const unknown = isUnknownCursorError(detail, code);
        if (oversized) {
          this.recordOversizedSince(this.opts.catchUpSince);
        } else if (unknown) {
          this.recordRejectedSince(this.opts.catchUpSince);
          if (this.lastEntryId === this.opts.catchUpSince) this.unheldSavedCursor = true;
        }
        if (this.runtime === "pi") {
          // A refused catch-up (a saved cursor this session's history doesn't hold, such as an older runner's UI-event
          // id) is history sync, not the seat's resume: say so, and take a confirmed cursor from the history's tail.
          if (!oversized && this.lastEntryId === this.opts.catchUpSince) this.unheldSavedCursor = true;
          this.diag(`[pi-runner] History catch-up didn't run (${message}). That's history sync, separate from the seat's resume; reading the history cursor again.`);
          this.requestCursorRefresh(true);
          return;
        }
        this.diag(`[${this.runtime}-runner] ERROR rpc: ${message}`);
        if (!this.catchUpReplayLossReported) {
          this.catchUpReplayLossReported = true;
          this.diag(`[${this.runtime}-runner] Startup restore replay was lost; later cursor refreshes will advance without replaying missed history.`);
        }
        if (unknown && this.unheldSavedCursor) {
          this.requestCursorRefresh(true);
        }
        return;
      }
      if (this.isCursorRefreshId(record.id)) {
        const failed = this.pendingRefreshes.get(record.id);
        if (failed) {
          this.pendingRefreshes.delete(record.id);
          if (OVERSIZED_RESTORE_ERROR_RE.test(detail)) {
            if (failed.requestSince !== undefined) {
              this.recordOversizedSince(failed.requestSince);
            } else {
              this.unanchoredFullReadOversized = true;
            }
          }
          if (failed.seq >= this.lastSettledRefreshSeq) {
            this.lastSettledRefreshSeq = failed.seq;
            if (failed.requestSince !== undefined && isUnknownCursorError(detail, code)) {
              this.recordRejectedSince(failed.requestSince);
              if (failed.requestSince === this.lastEntryId) this.unheldSavedCursor = true;
              this.diag(`[${this.runtime}-runner] ERROR rpc: ${message}`);
              if (!failed.isRecovery) this.requestCursorRefresh(true);
              return;
            }
          }
        }
      }
      this.diag(`[${this.runtime}-runner] ERROR rpc: ${message}`);
      // Only a rejected input means the seat cannot do the requested work.
      // A mistimed /abort (or any control command) leaves the seat idle.
      // Built-in Pi keeps its own handling; OMP and `protocol: pi-rpc`
      // community harnesses must raise attention here because a refused
      // prompt/steer/follow_up is the seat being unable to work at all —
      // e.g. a missing or invalid credential.
      if (this.runtime !== "pi" && typeof record.command === "string" && Object.hasOwn(INPUT_COMMANDS, record.command)) {
        this.raiseAttention("runtime_error", "input");
      }
      return;
    }
    if (record.id === GET_STATE_ID) {
      const data = (record.data ?? record.state ?? record) as Record<string, unknown>;
      const sessionFile = typeof data.sessionFile === "string" ? data.sessionFile : undefined;
      const sessionId = typeof data.sessionId === "string" ? data.sessionId : undefined;
      this.sessionFile = sessionFile ?? this.sessionFile;
      this.sessionId = sessionId ?? this.sessionId;
      const wasReady = this.ready;
      this.nativeQueueStateAvailable = typeof data.isStreaming === "boolean" && Number.isSafeInteger(data.pendingMessageCount) && Number(data.pendingMessageCount) >= 0;
      this.ready = this.runtime === "pi" || !!this.sessionFile;
      if (this.ready) this.pumpManaged();
      if (!this.ready) {
        if (this.runtime === "omp") {
          this.diag("[omp-runner] ERROR rpc get_state returned no session file; cannot provide a resume token");
          this.io.stopChild?.();
          return;
        }
        // For custom protocol: pi-rpc community harnesses, reporting no session file
        // reads as needing attention rather than stopping the child process.
        this.diag(`[${this.runtime}-runner] ERROR rpc get_state returned no session file; cannot provide a resume token`);
        this.paneError = true;
        this.refreshPaneStatus();
        this.raiseAttention("runtime_error", "state");
        return;
      }
      this.writeSidecar({});
      if (this.resumedElsewhere()) {
        // The sidecar names the reported file, so the launch refuses it at once; the identity isn't posted (below), and the
        // seat asks for attention rather than beating idle on a session nothing records.
        this.io.mirrorLine(`[${this.runtime}-runner] ERROR resume: get_state reports ${this.sessionFile}, not the requested ${this.opts.requestedSessionFile}; its identity isn't reported`);
        this.paneError = true;
        this.refreshPaneStatus();
        this.raiseAttention("runtime_error", "state");
        return;
      }
      if (!wasReady) {
        // Only the initial transition to ready announces READY in the pane.
        // Subsequent get_state evaluations confirm liveness silently to avoid
        // terminal output spam while preserving state updates.
        this.io.mirrorLine(`${this.runtime === "omp" ? "[omp-runner] READY" : PI_RUNNER_READY_MARKER} session=${this.sessionFile ?? "unknown"}`);
        this.paneError = false;
        this.refreshPaneStatus();
      }
      // Re-post session identity on every successful get_state reply so the
      // daemon can discover replacement runners and keep session records current.
      this.postSessionIdentity();
      return;
    }
    if (this.isCursorRefreshId(record.id) || record.id === CATCH_UP_ID) {
      const isCatchUp = record.id === CATCH_UP_ID;
      let meta: { id: string; seq: number; sentSeq: number; requestSince: string | undefined; anchorId?: string; isRecovery?: boolean } | undefined;
      if (isCatchUp) {
        this.catchUpPending = false;
        this.catchUpSuspectedOversizedDrop = false;
      } else {
        meta = this.pendingRefreshes.get(record.id);
        if (this.refreshSequence > 0 && !meta) return;
        if (meta) this.pendingRefreshes.delete(record.id);
      }
      const rawData = record.data !== null && typeof record.data === "object" && !Array.isArray(record.data)
        ? record.data as Record<string, unknown>
        : undefined;
      const rawEntries = Array.isArray(rawData?.entries) ? rawData.entries : (Array.isArray(record.entries) ? record.entries : null);
      if (rawEntries === null) {
        if (meta && meta.seq >= this.lastSettledRefreshSeq) this.lastSettledRefreshSeq = meta.seq;
        return;
      }
      const entries = rawEntries;
      // The saved entries are the runner's only source of the ending message's entry id: keep the latest batch
      //  and settle any terminal turn result waiting for the id it names.
      this.savedEntries = entries;
      this.settleHeldTurnResult();
      const last = entries.at(-1);
      const lastId = last !== null && typeof last === "object" && !Array.isArray(last)
        && typeof (last as Record<string, unknown>).id === "string" && ((last as Record<string, unknown>).id as string).length > 0
        ? (last as Record<string, unknown>).id as string
        : undefined;
      if (entries.length > 0 && lastId === undefined) {
        if (meta && meta.seq >= this.lastSettledRefreshSeq) this.lastSettledRefreshSeq = meta.seq;
        this.reportUsageFacts(entries);
        return;
      }
      if (!isCatchUp && meta !== undefined && meta.seq < this.lastSettledRefreshSeq) {
        this.reportUsageFacts(entries);
        return;
      }
      if (meta) this.lastSettledRefreshSeq = meta.seq;

      if (isCatchUp) {
        if (this.opts.catchUpSince) {
          this.oversizedSinceIds.delete(this.opts.catchUpSince);
          this.rejectedSinceIds.delete(this.opts.catchUpSince);
        }
        if (this.lastEntryId === this.opts.catchUpSince) this.unheldSavedCursor = false;
        const canAdvance = lastId !== undefined && lastId !== this.lastEntryId
          && (this.lastCursorAdvanceSeq <= this.catchUpSentSeq
            || (this.lastEntryId !== undefined && this.entriesContainId(entries, this.lastEntryId)));
        if (canAdvance) {
          this.lastEntryId = lastId;
          this.unheldSavedCursor = false;
          this.rejectedSinceIds.delete(lastId);
          this.lastCursorAdvanceSeq = ++this.cursorSeq;
          this.writeSidecar({});
        }
      } else {
        if (meta?.requestSince !== undefined) {
          this.oversizedSinceIds.delete(meta.requestSince);
          this.rejectedSinceIds.delete(meta.requestSince);
        } else if (meta !== undefined) {
          this.unanchoredFullReadOversized = false;
        }
        const confirmedId = entries.length === 0
          ? (record.success === true ? meta?.anchorId : undefined)
          : lastId;
        if (confirmedId !== undefined) {
          const canAdvance = meta === undefined
            || meta.sentSeq >= this.liveCursorSeq
            || (lastId !== undefined && this.lastEntryId !== undefined && this.entriesContainId(entries, this.lastEntryId));
          if (canAdvance) {
            this.unheldSavedCursor = false;
            this.rejectedSinceIds.delete(confirmedId);
            if (this.lastEntryId !== confirmedId) {
              this.lastEntryId = confirmedId;
              this.lastCursorAdvanceSeq = ++this.cursorSeq;
              this.writeSidecar({});
            }
          }
        }
      }
      this.reportUsageFacts(entries);
      return;
    }
  }

  private isCursorRefreshId(id: unknown): id is string {
    return id === CURSOR_REFRESH_ID || (typeof id === "string" && id.startsWith(`${CURSOR_REFRESH_ID}:`));
  }

  /** Matches main reportUsageFacts predicate: Pi --usage-facts seats keep full get_entries refreshes for retry. */
  private isPiUsageFactsActive(): boolean {
    return Boolean(this.opts.usageFacts) && this.runtime === "pi" && Boolean(this.io.postUsageFacts);
  }

  private readableSessionFile(): string | undefined {
    return !this.resumedElsewhere() ? this.sessionFile : undefined;
  }

  private entriesContainId(entries: unknown[], targetId: string): boolean {
    for (const entry of entries) {
      if (entry !== null && typeof entry === "object" && !Array.isArray(entry) && (entry as { id?: unknown }).id === targetId) {
        return true;
      }
    }
    return false;
  }

  private dispatchCursorRefresh(since: string | undefined, anchorId?: string, isRecovery = false): void {
    const seq = ++this.refreshSequence;
    const sentSeq = ++this.cursorSeq;
    const id = seq === 1 ? CURSOR_REFRESH_ID : `${CURSOR_REFRESH_ID}:${seq}`;
    if (this.pendingRefreshes.size >= MAX_PENDING_CURSOR_REFRESHES) {
      const oldestKey = this.pendingRefreshes.keys().next().value;
      if (oldestKey !== undefined) {
        const evicted = this.pendingRefreshes.get(oldestKey);
        this.pendingRefreshes.delete(oldestKey);
        if (evicted?.suspectedOversizedDrop) {
          if (evicted.requestSince !== undefined) this.recordOversizedSince(evicted.requestSince);
          else this.unanchoredFullReadOversized = true;
        }
      }
    }
    this.pendingRefreshes.set(id, {
      id,
      seq,
      sentSeq,
      dispatchedTurn: this.completedTurns,
      requestSince: since,
      ...(anchorId ? { anchorId } : {}),
      ...(isRecovery ? { isRecovery: true } : {}),
    });
    this.sendRpc(since ? { type: "get_entries", since, id } : { type: "get_entries", id });
  }

  private recordOversizedSince(since: string | undefined): void {
    if (!since || this.oversizedSinceIds.has(since)) return;
    if (this.oversizedSinceIds.size >= MAX_PENDING_CURSOR_REFRESHES) {
      const oldest = this.oversizedSinceIds.keys().next().value;
      if (oldest !== undefined) this.oversizedSinceIds.delete(oldest);
    }
    this.oversizedSinceIds.add(since);
  }

  private recordRejectedSince(since: string | undefined): void {
    if (!since || this.rejectedSinceIds.has(since)) return;
    if (this.rejectedSinceIds.size >= MAX_PENDING_CURSOR_REFRESHES) {
      const oldest = this.rejectedSinceIds.keys().next().value;
      if (oldest !== undefined) this.rejectedSinceIds.delete(oldest);
    }
    this.rejectedSinceIds.add(since);
  }

  private isSinceBlockedOversized(since: string): boolean {
    if (this.oversizedSinceIds.has(since)) return true;
    if (this.catchUpSuspectedOversizedDrop && this.opts.catchUpSince === since) return true;
    for (const pending of this.pendingRefreshes.values()) {
      if (pending.suspectedOversizedDrop && pending.requestSince === since) return true;
    }
    return false;
  }

  private isUnanchoredBlockedOversized(): boolean {
    if (this.unanchoredFullReadOversized) return true;
    for (const pending of this.pendingRefreshes.values()) {
      if (pending.suspectedOversizedDrop && pending.requestSince === undefined) return true;
    }
    return false;
  }

  private hasInFlightUnanchoredRefresh(): boolean {
    for (const pending of this.pendingRefreshes.values()) {
      if (
        pending.requestSince === undefined
        && pending.seq > this.lastSettledRefreshSeq
        && !pending.suspectedOversizedDrop
        && !pending.mayHaveBeenDropped
        && this.completedTurns - pending.dispatchedTurn < MAX_UNANCHORED_REFRESH_HOLD_TURNS
      ) {
        return true;
      }
    }
    return false;
  }

  /** #1275: refresh the cursor boundedly using `since` from the saved position or local session tail,
   *  keeping full reads for active Pi --usage-facts seats. */
  private requestCursorRefresh(isRecovery = false, allowUnanchoredFullRead = true): void {
    if (this.isPiUsageFactsActive()) {
      this.dispatchCursorRefresh(undefined, undefined, isRecovery);
      return;
    }
    let skippedOversizedSince = false;
    if (!this.unheldSavedCursor && this.lastEntryId !== undefined && !this.rejectedSinceIds.has(this.lastEntryId)) {
      if (!this.isSinceBlockedOversized(this.lastEntryId)) {
        this.dispatchCursorRefresh(this.lastEntryId, undefined, isRecovery);
        return;
      }
      skippedOversizedSince = true;
    }
    const sessionFile = this.readableSessionFile();
    const tailId = sessionFile ? this.io.readLastEntryId?.(sessionFile) ?? null : null;
    if (tailId && !(this.unheldSavedCursor && tailId === this.lastEntryId) && !this.rejectedSinceIds.has(tailId)) {
      if (!this.isSinceBlockedOversized(tailId)) {
        this.dispatchCursorRefresh(tailId, tailId, isRecovery);
        return;
      }
      skippedOversizedSince = true;
    }
    if (!allowUnanchoredFullRead || skippedOversizedSince || this.isUnanchoredBlockedOversized() || this.hasInFlightUnanchoredRefresh()) {
      return;
    }
    this.dispatchCursorRefresh(undefined, undefined, isRecovery);
  }

  /** OPR.0.7.0.2: report usage from the persisted entries a get_entries response returned (catch-up after a
   *  restart, or the refresh after each agent_end). Pi only, and only with --usage-facts. Never live updates. */
  /** K4: what an observation shows Pi may hold for the rest of the process (an extension, a credential-bearing
   *  models.json entry, or a reading that couldn't be made) is sticky at once. */
  private noteTaint(e: PiCredentialEvidence): void {
    this.credentialTainted ??= credentialTaint(e)?.sticky ?? null;
  }

  private reportUsageFacts(entries: unknown[]): void {
    if (!this.opts.usageFacts || this.runtime !== "pi" || !this.io.postUsageFacts) return;
    if (this.usageBoundary === null) {
      const firstLine = this.sessionFile && this.io.readFirstLine ? this.io.readFirstLine(this.sessionFile) : null;
      this.usageBoundary = firstLine ? parsePiSessionHeader(firstLine) : null;
    }
    this.latestUsageEntries = entries;
    const { facts, malformed } = extractPiUsageFacts(entries, this.usageBoundary);
    if (this.opts.openRouterCharge && this.io.credentialEvidence) {
      // Each entry's credential is judged once, from the observations before and after it was first seen.
      const now = this.io.credentialEvidence();
      this.noteTaint(now);
      for (const fact of facts) {
        if (!this.chargeProvenance.has(fact.entryId)) {
          this.chargeProvenance.set(fact.entryId, this.credentialTainted
            ? { ok: false, reason: this.credentialTainted }
            : judgeChargeProvenance(this.lastCredentialEvidence, now, fact.entryTimestamp));
        }
      }
      this.lastCredentialEvidence = now;
    }
    // A new entry often shares the fork header's millisecond, and so can a copied one: only the parent session's
    // entry ids tell them apart. Read them in the background, only when such a tie needs deciding; meanwhile the
    // tie goes as unknown. A complete answer is kept and these entries are reported again with it; anything
    // else leaves the tie unknown, to be read again on a later refresh.
    const boundary = this.usageBoundary;
    if (boundary?.parentSession && !boundary.parentEntryIds && !this.parentReadInFlight && this.io.readSessionEntryIds
      && facts.some((fact) => !this.postedUsageEntryIds.has(fact.entryId) && tiesPiForkHeader(fact.entryTimestamp, boundary))) {
      this.parentReadInFlight = true;
      void this.io.readSessionEntryIds(boundary.parentSession).then((parentEntryIds) => {
        this.parentReadInFlight = false;
        if (!parentEntryIds || this.usageBoundary !== boundary) return;
        this.usageBoundary = { ...boundary, parentEntryIds };
        // The latest batch, so a tie that arrived while the read was under way settles now too.
        this.reportUsageFacts(this.latestUsageEntries);
      }, () => { this.parentReadInFlight = false; });
    }
    const fresh = facts.filter((fact) => !this.postedUsageEntryIds.has(fact.entryId));
    if (fresh.length === 0 && malformed === 0) return;
    void this.io.postUsageFacts({
      sessionName: this.identity.sessionName,
      nodeId: this.identity.nodeId,
      generation: this.identity.generation,
      piSessionId: this.sessionId,
      sessionCreatedAt: this.usageBoundary?.createdAt ?? null,
      forked: this.usageBoundary ? this.usageBoundary.parentSession !== null : null,
      facts: fresh,
      malformed,
      ...(this.opts.openRouterCharge ? { wantCharged: true } : {}),
    }).then((result) => {
      // Only a stored fact with a known origin is done: a failed post, or an origin not settled yet (no readable
      // header, or a tie with an unreadable parent), is sent again with the next refresh (the store upgrades an
      // unknown origin once it is known).
      if (result === false) return;
      for (const fact of fresh) if (fact.origin !== "unknown") this.postedUsageEntryIds.add(fact.entryId);
      // K4: the charge is looked up only for facts the daemon has stored, never for one it already has.
      if (this.opts.openRouterCharge && this.sessionId && this.io.enqueueChargeLookups) {
        this.io.enqueueChargeLookups(this.sessionId, fresh.map((fact) => ({
          fact, provenance: this.chargeProvenance.get(fact.entryId) ?? { ok: false, reason: "its credential wasn't observed" },
        })), new Set(typeof result === "object" ? result.charged : []));
      }
    }, () => { /* best-effort: resent on the next refresh */ });
  }

  private raiseAttention(subtype: "runtime_error" | "permission_prompt" | "transient_turn_error", owner: "assistant" | "input" | "state"): void {
    // Persistent failures and denied approvals outrank transient failures.
    // Only emit when attention changes or intervening activity replaced it.
    const next = this.attention === "runtime_error" ? this.attention
      : this.attention === "permission_prompt" && subtype === "transient_turn_error" ? this.attention : subtype;
    // The owner records the source even when the post is deduplicated: an
    // input or state raise PINS the owner (a later assistant error of the
    // same subtype must not make it releasable), and an assistant raise
    // updates the owner only when an assistant failure is what is held.
    const ownerNext = this.attentionOwner !== null && this.attentionOwner !== "assistant" && owner === "assistant"
      ? this.attentionOwner : owner;
    if (this.attention === next && this.attentionIsLatest) {
      this.attentionOwner = ownerNext;
      return;
    }
    this.attention = next;
    this.attentionOwner = ownerNext;
    this.attentionIsLatest = true;
    this.io.postActivity(this.activityPayload("Notification", next === "transient_turn_error" ? "runtime_error" : next));
    this.refreshPaneStatus();
  }

  /** Idle and streaming heartbeat. A Pi runner only reports at turn and tool boundaries, and the
   *  daemon reads any hook older than its freshness window as `unknown` (`stale_runtime_hook`): an
   *  idle seat read `unknown` five minutes after its last turn, and a seat mid-turn read `unknown`
   *  through a long silent LLM request (the seat-activity oracle stops a bare working hook from
   *  deciding after 15s, HOOK_AUTHORITY_WINDOW_MS). Beat while ready and not waiting on the
   *  operator: idle (Stop) when no turn is in flight, and while `streaming` says one is, the
   *  contract's working beat (`active` / `liveness`, section 4) for the run's accepted turn, each
   *  at most once per its own interval behind the newest real event. Same honesty
   *  rule: a runner that dies stops beating and the seat goes back to `unknown` (handlePiExit
   *  clears `ready`, so no beat outlives the process it vouches for). Pi only; the OMP identity
   *  handshake has its own retry.
   *
   *  Liveness of `streaming` (CodeRabbit 2336): the flag opens on agent_start/turn_start and
   *  closes only on agent_end — can a turn end without one? Pi's run loop (dist/bundle/chunks,
   *  runLoop, pi 0.84.4) emits agent_end on every exit: `stopReason === "error" ||
   *  "aborted"` → finishTurn, turn_end, agent_end, return; decision end → turn_end, agent_end,
   *  return; loop break → agent_end. That covers /abort (stopReason "aborted"), assistant errors
   *  and exhausted auto-retries (stopReason "error"), and turns opened by turn_start alone
   *  (turn_start fires only inside runLoop). A child crash is handlePiExit's honest exit, not a
   *  silent working state. So a lost agent_end is not a Pi outcome, and no time limit is needed
   *  on the beat — long silent turns stay covered. */
  heartbeat(): void {
    void this.retryTurnResults();
    // A terminal result still waiting for its saved-entry id cannot wait forever: a refresh reply was lost or
    //  settled without the entry, so post it without the id. Checked before the readiness gates so a runner
    //  between turns (or one whose child just exited) still releases the report.
    if (this.heldTurnResult !== null && this.heldTurnResultAtMs !== null
      && Date.parse(this.io.now()) - this.heldTurnResultAtMs >= TURN_RESULT_ENTRY_ID_WAIT_MS) {
      this.flushHeldTurnResult();
    }
    if (this.runtime === "omp" || !this.ready || this.attention) return;
    const now = Date.parse(this.io.now());
    if (this.streaming) {
      if (this.lastActivityPostMs !== null && now - this.lastActivityPostMs < STREAM_HEARTBEAT_MS) return;
      this.io.postActivity(this.activityPayload("active", "liveness", { turnId: String(this.turn), livenessSeconds: WORK_LIVENESS_SECONDS }));
      return;
    }
    // `streaming` follows only agent_start/agent_end; turn_start, compaction and auto-retry also report the agent
    // working. Beat only when the last thing posted was a Stop (or nothing yet), so a beat never lands mid-turn.
    if (this.lastPostedHook !== null && this.lastPostedHook !== "Stop") return;
    if (this.lastHeartbeatMs !== null && now - this.lastHeartbeatMs < IDLE_HEARTBEAT_MS) return;
    this.io.postActivity(this.activityPayload("Stop", "idle_heartbeat"));
  }

  private clearAttention(): void {
    this.attention = null;
    this.attentionOwner = null;
    this.attentionIsLatest = false;
    this.refreshPaneStatus();
  }

  /** A diagnostic stays in the transcript — the readiness probe and the operator both read
   *  it there; a pane with a status line pins the latest one as a convenience copy. */
  private diag(text: string): void {
    this.io.mirrorLine(text);
    this.io.diagnostic?.(text);
  }

  /** The pane's status row: what this seat runs, and the state the runner observed.
   *  Only what is known is shown — a model or effort the launch did not name is omitted,
   *  and a seat that is not ready yet, waiting on the operator, or failed never reads as
   *  idle. Plain text; the pane owns clipping and repainting. */
  private refreshPaneStatus(): void {
    if (!this.io.status) return;
    const parts: string[] = [];
    // The labels are runner-owned text painted as given: neutralize terminal controls so a
    // configured value cannot act on the terminal, exactly as diagnostics are treated.
    if (this.opts.model) parts.push(paneLabel(this.opts.model));
    if (this.opts.thinking) parts.push(`thinking:${paneLabel(this.opts.thinking)}`);
    parts.push(this.paneState());
    this.io.status(parts.join(" \u00b7 "));
  }

  private paneState(): string {
    if (this.paneExited) return "exited";
    if (!this.ready) return this.paneError ? "error" : "starting";
    if (this.attention === "permission_prompt") return "waiting for input";
    if (this.attention === "runtime_error") return "error";
    if (this.attention === "transient_turn_error") return "retrying";
    // A known failure outranks an open turn, and an observed retry outranks "working".
    if (this.paneError) return "error";
    if (this.paneRetrying) return "retrying";
    if (this.streaming) return "working";
    return "idle";
  }

  /** Emphasis for the lines the runner writes itself; model output stays plain. */
  private get style(): PaneStyle { return this.opts.style ?? STYLE; }

  private handleEvent(event: Record<string, unknown>): void {
    const role = (event.message as { role?: unknown } | undefined)?.role;
    if ((event.type === "message_start" || event.type === "message_end") && (role === "user" || role === "assistant")) {
      this.usedConversation = true;
    }
    this.postTurnResult(this.turnResults.observe(event));
    if (this.runtime === "pi" && (event.type === "compaction_start" || event.type === "compaction_end")) {
      const identity = {
        ...(typeof event.requestId === "string" ? { requestId: event.requestId } : {}),
        ...(typeof event.reason === "string" ? { reason: event.reason } : {}),
      };
      // The attempt id OpenRig's reserved input named rides the runner's native
      // compact command and returns here. An automatic run (threshold/overflow)
      // never takes it, so its result cannot answer a requested attempt.
      const manualReason = typeof event.reason !== "string" || event.reason === "manual";
      if (event.type === "compaction_start") {
        const attemptId = manualReason ? this.pendingCompactAttemptId ?? undefined : undefined;
        if (attemptId) {
          this.pendingCompactAttemptId = null;
          this.pendingCompaction = undefined;
        }
        this.compaction = { ...(attemptId ? { attemptId } : {}), ...identity, startedAt: this.io.now() };
      } else {
        const result = event.result;
        const summary = result !== null && typeof result === "object" ? Object.fromEntries(
          Object.entries(result).filter(([key, value]) =>
            (["summary", "firstKeptEntryId"].includes(key) && typeof value === "string") ||
            (["tokensBefore", "estimatedTokensAfter"].includes(key) && typeof value === "number")),
        ) : undefined;
        const attemptId = this.compaction?.attemptId
          ?? (manualReason ? this.pendingCompactAttemptId ?? undefined : undefined);
        if (attemptId && this.pendingCompactAttemptId === attemptId) this.pendingCompactAttemptId = null;
        this.compaction = { ...this.compaction, ...(attemptId ? { attemptId } : {}), ...identity, endedAt: this.io.now(),
          ...(result === null ? { result: null } : summary ? { result: summary } : {}),
          ...(typeof event.aborted === "boolean" ? { aborted: event.aborted } : {}),
          ...(typeof event.willRetry === "boolean" ? { willRetry: event.willRetry } : {}),
          ...(typeof event.errorMessage === "string" ? { errorMessage: event.errorMessage } : {}),
        };
        // Keep the attempt-stamped record beside `compaction`: a later automatic
        // run replaces that field, and this request must still read completed.
        if (this.compaction.attemptId) this.requestedCompaction = this.compaction;
      }
      this.writeSidecar({});
    }
    if (event.type === "queue_update") {
      if (this.cancellation?.submitted && (!Array.isArray(event.steering) || !event.steering.every(text => typeof text === "string") || !Array.isArray(event.followUp) || !event.followUp.every(text => typeof text === "string") || event.steering.length > 0 || event.followUp.length > 0))
        this.cancellation.pendingMessages = Math.max(1, this.cancellation.pendingMessages ?? 0);
      this.nativeQueues = Array.isArray(event.steering) && event.steering.every(text => typeof text === "string")
        && Array.isArray(event.followUp) && event.followUp.every(text => typeof text === "string")
        ? { steering: event.steering as string[], followUp: event.followUp as string[] } : null;
    }
    if (event.type === "agent_settled" && this.cancellation?.ended) {
      if (typeof event.aborted === "boolean") this.cancellation.aborted = event.aborted;
      this.finishEndedNativeCancellation(true);
    }
    if (this.cancellation && this.nativeTurn?.id === this.cancellation.target.nativeTurnId) {
      const message = event.message as { role?: string; stopReason?: string } | undefined;
      if (event.type === "message_end" && message?.role === "assistant" && message.stopReason === "aborted") this.cancellation.aborted = true;
      if (event.type === "agent_end") this.cancellation.ended = true;
    }

    if (event.type === "extension_ui_request") {
      const method = event.method;
      const dialog = method === "select" || method === "confirm" || method === "input" || method === "editor";
      const detail = displayText([event.title, event.message].filter((text): text is string => typeof text === "string").join(" — "));
      if (this.runtime !== "omp" && !dialog) {
        if (method === "notify") this.diag(`[${this.runtime}-runner] ${detail}`);
        return; // Pi notifications and other fire-and-forget UI requests expect no answer.
      }
      // RPC does not mount an interactive UI. Reply at once; otherwise the
      // child can wait forever for approval that cannot be given in the pane.
      if (typeof event.id === "string") {
        this.sendRpc({ type: "extension_ui_response", id: event.id, cancelled: true });
      }
      if (dialog) {
        this.diag(this.runtime !== "omp"
          ? `[${this.runtime}-runner] Extension ${method}: ${detail}; cancelled because the managed RPC pane cannot answer it. Operator action required: review the cancelled request and re-send an instruction the extension can complete without a dialog.`
          : "[omp-runner] Approval/input requested; cancelled because the managed RPC pane cannot answer it. Operator action required: review the denied action and re-send a safe instruction, or change the seat permission policy explicitly.");
        this.raiseAttention("permission_prompt", "input");
      }
      return;
    }
    const message = event.message as Record<string, unknown> | undefined;
    if (event.type === "agent_start" || (event.type === "message_start" && message?.role === "assistant")) {
      this.assistantErrorShown = false;
      // A new assistant message supersedes the failed one it follows, even in the same turn.
      if (event.type === "message_start" && this.paneError) {
        this.paneError = false;
        this.refreshPaneStatus();
      }
    }
    // Durable cursor (#2117, #2870, #1275): explicit entryId string takes precedence (empty string
    // leaves cursor put, as on main); on OMP without entryId, non-empty event.id advances it
    // (Pi requires explicit entryId only).
    const entryId = typeof event.entryId === "string"
      ? event.entryId
      : (this.runtime === "omp" && typeof event.id === "string" ? event.id : undefined);
    if (entryId) {
      this.lastEntryId = entryId;
      this.unheldSavedCursor = false;
      this.rejectedSinceIds.delete(entryId);
      this.liveCursorSeq = ++this.cursorSeq;
      this.lastCursorAdvanceSeq = this.liveCursorSeq;
      this.writeSidecar({});
    }

    if (event.type === "agent_start") {
      // An automatic retry's opening is not a new user run (Pi 0.87.1:
      // auto_retry_start, the backoff, then agent.continue() emits
      // agent_start + turn_start). Input- and state-owned attention survives
      // it — the retry correlation marks the opening; assistant-owned
      // attention yields to the new run, and a genuinely new run clears
      // everything, as every omp run still does.
      const retryOpening = this.retryOpeningPending;
      this.retryOpeningPending = false;
      this.runOpenedAsRetry = retryOpening;
      if (!(retryOpening && this.attentionOwner !== null && this.attentionOwner !== "assistant")) this.clearAttention();
      this.runEnded = false;
      this.io.clearStatus?.();
      this.paneError = false;
      this.paneRetrying = false;
      this.refreshPaneStatus();
    }
    // A retry replaces the failed attempt it retries, so the row follows the attempt until
    // its matching end, exit or a superseding turn.
    if (event.type === "auto_retry_start") {
      this.paneError = false;
      this.paneRetrying = true;
      this.refreshPaneStatus();
    }
    if (event.type === "auto_retry_end") {
      this.paneRetrying = false;
      this.refreshPaneStatus();
    }
    // A turn's opening supersedes the previous turn's failure — on either runtime, since
    // both can open a turn with turn_start alone. omp's attention policy is untouched.
    if (event.type === "turn_start") {
      this.paneError = false;
      this.paneRetrying = false;
      if (this.runtime === "omp" && !this.streaming) {
        // A turn the runtime opened itself is work in flight; agent_end still closes it.
        this.streaming = true;
      }
      this.refreshPaneStatus();
    }
    if (this.runtime !== "pi") {
      if (event.type === "agent_start" || event.type === "turn_start"
        || (event.type === "message_start" && message?.role === "assistant")
        || ((event.type === "message_end" || event.type === "turn_end")
          && message?.role === "assistant" && message.stopReason !== "error")) this.retryFailure = null;
      if (event.type === "auto_retry_start") {
        this.retryAttempt = Number.isInteger(event.attempt) && (event.attempt as number) > 0 ? event.attempt as number : null;
        this.retryFailure = null;
        if (this.runtime !== "omp" && this.runtime !== "pi") this.retryOpeningPending = true;
      }
      // A successful automatic retry supersedes the failed attempt.
      // OMP keeps its existing clear. A fork's retry start releases only what
      // this run's assistant failure raised — a refused input's or a get_state
      // attention stays held through the backoff.
      if (event.type === "auto_retry_start" && (this.attention === "runtime_error" || this.attention === "transient_turn_error")
        && (this.runtime === "omp" || this.attentionOwner === "assistant")) this.clearAttention();
      // Some paths omit agent_start; turn_start still opens a new turn.
      if (event.type === "turn_start") { this.assistantErrorShown = false; this.runEnded = false; }
    }
    const wake = this.managedWake;
    const retriedWake = event.type === "agent_start" && wake?.retryPending ? wake : null;
    if (wake && wake.disposition === undefined && ["agent_start", "message_end", "agent_end"].includes(String(event.type))) wake.preDispositionEvents = true;
    if (event.type === "agent_start" && wake) {
      // Pi's own automatic retry reopens the same invocation.
      if (wake.wakeOpened && !wake.retryPending) wake.contaminated = true;
      // Earlier commentary stays in the answer, but the retried run has to add its own text to complete.
      if (wake.retryPending) wake.retryAnswerStart = wake.answer!.length;
      wake.wakeOpened = true;
      wake.retryPending = false;
    }
    if (event.type === "message_end" && wake && wake.disposition === "started" && !wake.preDispositionEvents && wake.wakeOpened) {
      const assistant = event.message as { role?: string; content?: Array<{ type: string; text?: string }>; stopReason?: string } | undefined;
      if (assistant?.role === "assistant") {
        // A failed attempt's partial text is no part of the answer a retry gives.
        if (assistant.stopReason !== "error") wake.answer!.push(...(Array.isArray(assistant.content) ? assistant.content : []).filter(part => part.type === "text" && typeof part.text === "string").map(part => part.text!));
        wake.stopReason = assistant.stopReason;
      }
    }
    const mapped = mapPiEvent(event, this.runtime, this.style);
    // A working beat counts only for the latest accepted turn. Pi's runs start from this runner's prompts, so the run
    // that opens is posted as one, before its first event; a prompt Pi handles without a run opens none. A prompt sent
    // into an open run is accepted as it's sent (acceptIntoOpenRun).
    if (this.runtime === "pi" && event.type === "agent_start" && this.nativeTurn) this.managedQuarantined = true;
    const opening = this.runtime !== "omp" && mapped.streaming === true && !this.streaming;
    if (mapped.streaming !== undefined) {
      const changed = this.streaming !== mapped.streaming;
      this.streaming = mapped.streaming;
      if (changed) this.refreshPaneStatus();
    }
    if (this.cancellation && (this.cancellation.submitted || this.cancellation.ended) && (event.type === "agent_start" || opening))
      this.finishNativeCancellation(this.cancellation.submitted ? "requested" : "not-this-turn", "native_settlement_superseded");
    if (opening) {
      setImmediate(() => this.pumpManaged());
      this.turn += 1;
      this.epochSteers.clear(); this.personSteers.clear(); this.nativeQueues = null;
      // A person who typed during the backoff may have started this run, and their prompt sets pendingManagedStart too.
      this.nativeTurn = { id: `pi-invocation-${++this.nativeEpoch}`, accepted: [String(this.turn)], owned: !retriedWake?.contaminated && (this.pendingManagedStart || retriedWake?.retryOwned === true) };
      if (retriedWake) retriedWake.retryTurnId = this.nativeTurn.id;
      this.reportNativeTurn("opened");
      for (const entry of this.pendingNativeInputs) {
        entry.nativeTurnId = this.nativeTurn.id; entry.acceptedTurnId = String(this.turn);
        if (entry.frame.kind === "input" && entry.nativeAccepted && entry.disposition === "started") {
          entry.state = "terminal"; this.reportManaged(entry, "result", { kind: "input", accepted: true });
        }
      }
      this.pendingNativeInputs.clear();
      // A newly accepted prompt is a new user run: any retry correlation (and
      // its pending opening mark) ended with the previous run. The automatic
      // retry's OWN opening also counts as an opening (streaming false→true
      // after agent_end) — there the correlation must SURVIVE, or a failure
      // inside the retry raises persistent and the terminal summary can no
      // longer match. The mark is CONSUMED here: exactly one opening — the
      // retry's — is exempt, so a later run that opens without an agent_start
      // (turn_start only) still resets the correlation.
      const retryOwnOpening = this.runOpenedAsRetry;
      this.runOpenedAsRetry = false;
      if (!retryOwnOpening) {
        this.retryAttempt = null;
        this.retryFailure = null;
        this.retryOpeningPending = false;
      }
      this.io.postActivity(this.activityPayload("UserPromptSubmit", "accepted", { turnId: String(this.turn) }));
    }
    // OMP and Pi write their session file lazily; re-announce identity until
    // the daemon confirms the token. Pi writes it at its first user message, just
    // after reporting that message's end, so that is the earliest point to look;
    // each turn's end and the retry tick follow until the token is stored.
    if (event.type === "message_end" && this.runtime === "pi" && message?.role === "user") this.postSessionIdentity();
    if (event.type === "agent_end" && (this.runtime === "omp" || this.runtime === "pi")) this.postSessionIdentity();
    // A retry cancelled during its backoff starts no further run. A harness without agent_settled
    // says so with a failed auto_retry_end.
    if (wake?.retryPending && (event.type === "agent_settled" || event.type === "auto_retry_end" && event.success === false)) {
      wake.nativeTerminal = true; this.finishManagedWake(wake);
      setImmediate(() => this.pumpManaged());
    }
    if (event.type === "agent_end") {
      // A retry that never reported its end must not outlive the turn it belonged to.
      if (this.paneRetrying) {
        this.paneRetrying = false;
        this.refreshPaneStatus();
      }
      this.idleRevision = -1;
      this.pendingManagedStart = false;
      if (wake) wake.retryOwned = this.nativeTurn?.owned;
      this.reportNativeTurn("closed"); this.nativeTurn = null;
      this.finishEndedNativeCancellation();
      // With `willRetry`, this ends one attempt: the wake waits for the retried run, or agent_settled.
      if (wake) {
        wake.retryPending = (event as { willRetry?: unknown }).willRetry === true;
        if (!wake.retryPending) { wake.nativeTerminal = true; this.finishManagedWake(wake); }
      }
      setImmediate(() => { this.pumpPersonPrompts(); this.pumpManaged(); });
      // QA RED fold: live events do not reliably carry
      // session-entry ids, so the durable cursor starved (lastEntryId stayed
      // null in real runs). Refresh it from the source of truth after every
      // completed turn using a bounded read (#1275).
      const completedTurn = this.runtime !== "omp" || event.isTerminal !== false;
      this.requestCursorRefresh(false, completedTurn);
      if (completedTurn) this.completedTurns += 1;
      // A provider failure the harness says it will retry (Pi >=0.75.4 types
      // `willRetry` at agent_end) must not hold the seat through the backoff.
      // Release only the attention this run's assistant error raised; a
      // refused input or get_state attention is not this run's to clear.
      this.runEnded = true;
      if ((event as { willRetry?: unknown }).willRetry === true
        && this.attention !== null
        && this.attentionOwner === "assistant" && this.attentionIsLatest) {
        this.clearAttention();
      }
    }
    if (mapped.mirrorAppend) this.io.mirrorAppend(mapped.mirrorAppend);
    for (const line of mapped.mirrorLines) this.io.mirrorLine(line);
    if (mapped.errorNotice) {
      // Pi can announce the same failed message again when retries exhaust,
      // and OMP repeats it on turn_end. Keep the first useful detail even if
      // the repeat lacks it, then reset at the next assistant message/agent
      // turn, not at agent_end.
      if (event.type === "message_end" || !this.assistantErrorShown) {
        this.diag(mapped.errorNotice);
      }
      this.assistantErrorShown = true;
      // The failure is known: the row says so until a new turn starts, never idle.
      this.paneError = true;
      this.refreshPaneStatus();
      // Only typed, explicitly transient HTTP failures may release the send
      // guard at agent_end on status alone (OMP types the status). A fork's
      // untyped provider failure releases through `willRetry` at agent_end and
      // the harness's own retry summary instead. Unknown/auth/configuration
      // failures stay attention; diagnostic prose never decides retry safety.
      const status = message?.errorStatus;
      const transient = (event.type === "message_end" || event.type === "turn_end")
        && message?.role === "assistant" && message.stopReason === "error"
        && typeof status === "number" && [408, 429, 500, 502, 503, 504, 529].includes(status);
      // Built-in Pi leaves assistant failures as pane output; OMP and `protocol:
      // pi-rpc` community harnesses make them attention. The typed-transient
      // release needs a harness that types `errorStatus` (OMP does); an untyped
      // fork provider error releases instead through `willRetry` at agent_end
      // and a matched retry summary, while a final unretried failure stays held.
      if (this.runtime !== "pi") {
        const retrySummary = event.type === "auto_retry_end" && event.success === false
          && this.retryAttempt !== null && event.attempt === this.retryAttempt
          && this.retryFailure !== null && event.finalError === this.retryFailure
          && event.message === undefined && event.error === undefined;
        if (event.type !== "auto_retry_end") {
          // OMP records a retryable diagnostic only when the status is typed
          // transient; a pi-rpc fork never types `errorStatus` (Pi 0.87.1), so
          // its in-flight retry records the prose instead — never as a
          // classifier, only to match the harness's own retry summary.
          const retryable = this.runtime === "omp" ? transient : true;
          this.retryFailure = retryable && this.retryAttempt !== null && typeof message?.errorMessage === "string"
            && message.errorMessage.length > 0 ? message.errorMessage : null;
        } else if (!retrySummary) {
          this.retryFailure = null;
        }
        // A pi-rpc fork's failure while the harness has a retry in flight is
        // transient-class too (it never types errorStatus); a final unretried
        // failure stays runtime_error. OMP keeps its typed-status rule.
        const assistantFailure = (event.type === "message_end" || event.type === "turn_end")
          && message?.role === "assistant" && message.stopReason === "error";
        const forkRetried = this.runtime !== "omp" && this.retryAttempt !== null;
        const kind = transient || retrySummary || (assistantFailure && forkRetried)
          ? "transient_turn_error" : "runtime_error";
        // Pi 0.87.1 emits the terminal summary AFTER agent_end (willRetry:
        // false). By then the failure was already released at agent_end as
        // transient, and the correlation survives the run boundary on forks —
        // so a MATCHED summary after the run ended settles instead of raising
        // a fresh persistent error. A genuine unmatched failure still raises.
        if (retrySummary && this.runEnded && this.runtime !== "omp" && this.runtime !== "pi") {
          this.retryAttempt = null;
          this.retryFailure = null;
          return;
        }
        this.raiseAttention(kind, "assistant");
      }
    }
    if (this.runtime === "omp" && (event.type === "auto_retry_end" && event.success === true
      || event.type === "agent_end" && event.isTerminal !== false)) {
      this.retryAttempt = null;
      this.retryFailure = null;
    }
    // A fork's retry correlation survives agent_end (the summary follows it);
    // agent_settled and a new run are where it genuinely ends.
    if (this.runtime !== "pi" && this.runtime !== "omp" && event.type === "agent_settled") {
      this.retryAttempt = null;
      this.retryFailure = null;
      this.retryOpeningPending = false;
      this.runOpenedAsRetry = false;
    }
    if (!mapped.activity) return;
    if (event.type === "agent_end" && this.attention === "transient_turn_error") this.clearAttention();
    const compactionBeat = this.runtime === "pi" && mapped.activity.subtype === "compaction";
    try {
      if (mapped.activity.hookEvent === "Stop" && this.attention) {
        // The turn ended, but the operator still has to act. Drop the Stop; if
        // later activity replaced the attention, restore it as the final state.
        if (!this.attentionIsLatest) this.raiseAttention(this.attention, this.attentionOwner ?? "assistant");
      } else {
        this.attentionIsLatest = false;
        this.io.postActivity(this.activityPayload(mapped.activity.hookEvent, mapped.activity.subtype,
          compactionBeat ? { requestId: this.compaction?.requestId, reason: this.compaction?.reason,
            ...(event.type === "compaction_end" ? { endedAt: this.compaction?.endedAt } : {}) } : {}));
      }
    } finally {
      if (compactionBeat && event.type === "compaction_end") {
        this.lastPostedHook = null;
        this.lastHeartbeatMs = null;
      }
    }
  }

  /** Re-deliver OMP, Pi or managed run identity until the daemon confirms the resume token.
   *  Called from a timer so a daemon restart during the first turn cannot
   *  leave a seat with history but no restorable token. */
  retrySessionIdentity(): void {
    if (this.runtime === "omp") void this.retryTurnResults(); // OMP has no Pi heartbeat timer.
    if ((this.runtime === "omp" || this.runtime === "pi" || this.identity.runId) && this.ready) this.postSessionIdentity();
  }

  /** A resume that came up on another session file started a different session: the requested one stays the seat's. */
  private resumedElsewhere(): boolean {
    return !!this.opts.requestedSessionFile && !!this.sessionFile && !sameSessionFile(this.sessionFile, this.opts.requestedSessionFile);
  }

  private postSessionIdentity(): void {
    // Never the identity of a session other than the one this launch resumes: it would replace the seat's resume token.
    if (this.resumedElsewhere()) return;
    // OMP and Pi report a session file before they write it; until then there is no conversation to name.
    const lazyFile = this.runtime === "omp" || this.runtime === "pi";
    if (lazyFile && (!this.sessionFile || !this.io.sessionFileExists?.(this.sessionFile))) return;
    if ((lazyFile || this.identity.runId) && (this.identityPersisted || this.identityInFlight)) return;
    const result = this.io.postActivity({
      eventFamily: "session_identity",
      ...(this.identity.runId ? { runId: this.identity.runId } : {}),
      sessionName: this.identity.sessionName,
      nodeId: this.identity.nodeId ?? null,
      runtime: this.runtime,
      generation: this.identity.generation ?? null,
      hookEvent: "SessionStart",
      sessionId: this.sessionId ?? "unknown",
      sessionFile: this.sessionFile ?? null,
      occurredAt: this.io.now(),
    });
    if ((!lazyFile && !this.identity.runId) || !result) return;
    this.identityInFlight = true;
    void result.then(
      (body) => { if (body?.tokenPersisted === true) this.identityPersisted = true; },
      () => { /* unacknowledged; the next agent_end or retry tick re-posts */ },
    ).finally(() => { this.identityInFlight = false; });
  }

  /** Each activity post's place in this runner's event order: posts aren't awaited, so they can arrive out of order. */
  private activitySequence = 0;

  private activityPayload(hookEvent: string, subtype: string | null, extra: Record<string, unknown> = {}): Record<string, unknown> {
    this.lastPostedHook = hookEvent;
    this.lastActivityPostMs = Date.parse(this.io.now());
    // Any posted Stop is an idle report, so the next beat is due a full interval after it, not just after a beat.
    if (hookEvent === "Stop") this.lastHeartbeatMs = Date.parse(this.io.now());
    return {
      sequence: ++this.activitySequence,
      ...(this.identity.runId ? { runId: this.identity.runId } : {}),
      sessionName: this.identity.sessionName,
      nodeId: this.identity.nodeId ?? null,
      generation: this.identity.generation ?? null,
      runtime: this.runtime,
      hookEvent,
      subtype,
      // A Pi-protocol runner's idle report holds only while it keeps beating; the daemon expires it after two missed beats.
      ...(this.runtime !== "omp" && hookEvent === "Stop" && subtype !== `${this.runtime}_exited` ? { livenessSeconds: IDLE_HEARTBEAT_MS / 1000 } : {}),
      ...extra,
      occurredAt: this.io.now(),
    };
  }

  private writeSidecar(patch: Partial<PiRunnerState>): void {
    this.io.writeSidecar(this.sidecarState(patch));
  }

  /** The whole sidecar as this runner knows it now. */
  sidecarState(patch: Partial<PiRunnerState>): PiRunnerState {
    return {
      ready: this.ready,
      // Launch-attempt scope: every write is stamped so the daemon can
      // distinguish THIS runner instance's truth from stale artifacts.
      launchId: this.identity.launchId,
      sessionFile: this.sessionFile,
      sessionId: this.sessionId,
      lastEntryId: this.lastEntryId,
      ...(this.runtime === "pi" ? {
        compaction: this.compaction,
        requestedCompaction: this.requestedCompaction,
        pendingCompaction: this.pendingCompaction,
      } : {}),
      updatedAt: this.io.now(),
      ...patch,
    };
  }
}

// ── CLI entry ────────────────────────────────────────────────────────────────

interface RunnerArgs {
  accountHome?: string;
  runtime?: RunnerRuntime | string;
  command?: string;
  sessionName: string;
  stateRoot: string;
  cwd: string;
  launchId: string;
  model?: string;
  thinking?: string;
  trust: "approve" | "no-approve";
  sessionFile?: string;
  forkRef?: string;
  /** OPR.0.7.0.2: report usage facts from persisted entries (the daemon passes it when usage.pi_cost_facts is on). */
  usageFacts?: boolean;
  openRouterCharge?: boolean;
  /** Pi only: resolved launch_wrapper argv (wrapper[0] must be an absolute path). */
  launchWrapper?: string[];
}

export function parseRunnerArgs(argv: string[]): RunnerArgs {
  const args: Partial<RunnerArgs> & { trust?: "approve" | "no-approve" } = {};
  // The tokens read as flags; a value, such as a --thinking of "--approval-mode", never counts as one.
  const flags = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    flags.add(flag);
    const next = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${flag} requires a value`);
      return value;
    };
    switch (flag) {
      case "--command": args.command = next(); break;
      case "--session-name": args.sessionName = next(); break;
      case "--runtime": {
        const runtime = next();
        if (!runtime) throw new Error("runtime must not be empty");
        args.runtime = runtime;
        break;
      }
      case "--account-home": args.accountHome = next(); break;
      case "--state-root": args.stateRoot = next(); break;
      case "--cwd": args.cwd = next(); break;
      case "--launch-id": args.launchId = next(); break;
      case "--model": args.model = next(); break;
      case "--thinking": args.thinking = next(); break;
      case "--session": args.sessionFile = next(); break;
      case "--fork": args.forkRef = next(); break;
      case "--usage-facts": args.usageFacts = true; break;
      case "--openrouter-charge": args.openRouterCharge = true; break;
      case "--launch-wrapper-arg": {
        const arg = next();
        (args.launchWrapper ??= []).push(arg);
        break;
      }
      case "--approve": args.trust = "approve"; break;
      case "--no-approve": args.trust = "no-approve"; break;
      case "--approval-mode": {
        const mode = next();
        if (mode !== "yolo" && mode !== "always-ask") throw new Error(`unsupported OMP approval mode: ${mode}`);
        args.trust = mode === "yolo" ? "approve" : "no-approve";
        break;
      }
      default: throw new Error(`unknown flag: ${flag}`);
    }
  }
  if (!args.sessionName) throw new Error("--session-name is required");
  if (!args.stateRoot) throw new Error("--state-root is required");
  if (!args.cwd) throw new Error("--cwd is required");
  if (!args.launchId) throw new Error("--launch-id is required (launch-attempt scoping)");
  if (args.runtime === "omp") {
    if (!flags.has("--approval-mode") || flags.has("--approve") || flags.has("--no-approve")) {
      throw new Error("OMP requires --approval-mode yolo or always-ask, not Pi trust flags");
    }
  } else if (!args.trust || flags.has("--approval-mode")) {
    throw new Error("an explicit trust flag is required: --approve or --no-approve");
  }
  if (args.sessionFile && args.forkRef) throw new Error("--session and --fork are mutually exclusive");
  if (args.accountHome !== undefined && ((args.runtime ?? "pi") !== "pi" || !nodePath.isAbsolute(args.accountHome) || /[\0\r\n]/.test(args.accountHome))) {
    throw new Error("--account-home requires an absolute Pi account directory");
  }
  if (args.launchWrapper) {
    if (args.runtime === "omp") {
      throw new Error("--launch-wrapper-arg is only supported for the Pi runtime");
    }
    const validated = validateLaunchWrapper(args.launchWrapper);
    if (!validated[0] || !nodePath.isAbsolute(validated[0])) {
      throw new Error(`launch_wrapper[0]: runner requires an absolute executable path (got ${JSON.stringify(validated[0] ?? "")})`);
    }
    args.launchWrapper = validated;
  }
  return args as RunnerArgs;
}

function resolveActivityEndpoint(env: NodeJS.ProcessEnv): { baseUrl: string; token: string } | null {
  let baseUrl = env.OPENRIG_URL?.trim() || null;
  let token = env.OPENRIG_ACTIVITY_HOOK_TOKEN?.trim() || null;
  if (!baseUrl && env.OPENRIG_PORT) {
    const rawHost = env.OPENRIG_HOST?.trim() || "127.0.0.1";
    baseUrl = `http://${formatDaemonHostForUrl(rawHost)}:${env.OPENRIG_PORT.trim()}`;
  }
  if (!baseUrl || !token) {
    try {
      const home = env.OPENRIG_HOME?.trim() || nodePath.join(userHome(), ".openrig");
      const parsed = JSON.parse(fs.readFileSync(nodePath.join(home, "activity-endpoint.json"), "utf8"));
      if (!baseUrl && typeof parsed.baseUrl === "string") baseUrl = parsed.baseUrl;
      if (!token && typeof parsed.token === "string") token = parsed.token;
    } catch {
      // absent/malformed — activity POSTs no-op; the sidecar + mirror still work.
    }
  }
  return baseUrl && token ? { baseUrl, token } : null;
}

/** The runner-side sidecar handshake, extracted for hermetic testing (guard
 *  re-verdict): read the PRIOR record's durable cursor
 *  FIRST, then stamp the launch-scoped pending record — the write carries the
 *  cursor forward so no reset in the chain can erase it. `catchUpSince` is
 *  only surfaced when resuming: a fresh/fork session has no prior projection
 *  to catch up. */
export function prepareRunnerSidecar(
  fsOps: { readFile(p: string): string; writeFile(p: string, c: string): void; exists(p: string): boolean },
  runnerStatePath: string,
  launchId: string,
  resuming: boolean,
  now: () => string,
): { catchUpSince: string | undefined } {
  let prior: PiRunnerState | null = null;
  try {
    prior = fsOps.exists(runnerStatePath) ? parsePiRunnerState(fsOps.readFile(runnerStatePath)) : null;
  } catch { /* unreadable prior sidecar — treated as absent */ }
  try {
    fsOps.writeFile(runnerStatePath, JSON.stringify(buildPendingRunnerState(launchId, now(), prior)));
  } catch { /* best-effort; the adapter pre-writes an equivalent pending record */ }
  return { catchUpSince: resuming ? prior?.lastEntryId : undefined };
}

/** Wraps an async send so calls run one after another in call order; a send that rejects doesn't hold up the ones behind it. */
export function inOrder<A, R>(send: (arg: A) => Promise<R>): (arg: A) => Promise<R> {
  let tail: Promise<unknown> = Promise.resolve();
  return (arg) => {
    const result = tail.then(() => send(arg));
    tail = result.catch(() => undefined);
    return result;
  };
}

/** How often an OMP runner re-delivers an unconfirmed session identity. */
const IDENTITY_RETRY_MS = 30_000;
/** How long a terminal turn result waits for the saved-entry refresh to name its entry id before posting without one. */
const TURN_RESULT_ENTRY_ID_WAIT_MS = 10_000;
const MAX_PENDING_TURN_RESULTS = 128;
/** Below the daemon's 5 minute hook freshness window (AGENT_ACTIVITY_FRESHNESS_MS). */
const IDLE_HEARTBEAT_MS = 3 * 60_000;
/** One 5s scheduler tick drives both beats. CodeRabbit 2336: the first cut ticked every 15s, so a
 *  streaming beat could land ~15s (+ delivery) behind a real event — the edge of
 *  HOOK_AUTHORITY_WINDOW_MS, with a worst case near 25s. A 5s tick with a 5s minimum age posts a
 *  streaming beat 5–10s after the newest event or beat: inside the window with headroom. The idle
 *  beat's own 3-minute age gate makes the extra ticks free. */
const PI_HEARTBEAT_TICK_MS = 5_000;
/** Minimum age of the newest activity post before the streaming beat may re-assert it. */
const STREAM_HEARTBEAT_MS = 5_000;
/** How long one working beat counts (contract section 4). Beats land 5–10 s apart, well inside half of it. */
const WORK_LIVENESS_SECONDS = 30;

/** The Pi heartbeat scheduler — one 5s tick drives both beats (see PI_HEARTBEAT_TICK_MS).
 *  Exported so tests drive the real interval with fake timers instead of calling heartbeat()
 *  by hand, which is exactly the gap that hid the 15s-tick latency in the first cut. */
export function startHeartbeatTimer(core: { heartbeat(): void }, runtime: RunnerRuntime | string): { stop(): void } {
  if (runtime === "omp") return { stop() {} };
  const timer = setInterval(() => core.heartbeat(), PI_HEARTBEAT_TICK_MS);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}

export interface ExecutableResolverOps {
  isExecutable(path: string): boolean;
  realpath(path: string): string;
  /** Run a launcher (argv, no shell) and return its trimmed stdout. */
  run(file: string, args: string[], env: NodeJS.ProcessEnv): string;
}

const nodeResolverOps: ExecutableResolverOps = {
  isExecutable: (path) => {
    try {
      fs.accessSync(path, fs.constants.X_OK);
      return fs.statSync(path).isFile();
    } catch {
      return false;
    }
  },
  realpath: (path) => fs.realpathSync(path),
  run: (file, args, env) => execFileSync(file, args, { env, encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] }).trim(),
};

/** Resolve Pi on native Windows. npm installs it as `pi.cmd`, which spawn can't start without a shell, so the shared
 *  Windows resolver gives a native executable, or the Node and declared entry of a standard npm launcher (`prefix`). */
export function resolveWindowsPiCommand(
  name: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
): { ok: true; path: string; prefix: string[] } | { ok: false; error: string } {
  const searchPath = readPlatformEnv(env, "PATH", "win32") ?? "";
  const words = [name];
  let selected: string[];
  try {
    selected = resolveWindowsCommand(words, searchPath, readPlatformEnv(env, "PATHEXT", "win32"), cwd);
  } catch (err) {
    return { ok: false, error: `could not resolve ${name}: ${(err as Error).message}` };
  }
  // A miss returns the original array. A hit can preserve the spelling of an absolute executable.
  if (selected === words) return { ok: false, error: `'${name}' was not found on PATH (${searchPath})` };
  const [file, ...prefix] = selected;
  return { ok: true, path: file!, prefix };
}

/** Resolve `name` to the absolute path of the real binary, using the
 *  runner's own environment. The child later runs under a per-seat HOME, and
 *  version-manager shims (mise) find their target through HOME, so the shim
 *  itself must never be what the child executes. */
export function resolveRuntimeExecutable(
  name: string,
  env: NodeJS.ProcessEnv,
  ops: ExecutableResolverOps = nodeResolverOps,
  platform: NodeJS.Platform = process.platform,
): { ok: true; path: string } | { ok: false; error: string } {
  const paths = platform === "win32" ? nodePath.win32 : nodePath.posix;
  // A Windows name without an extension names a PATHEXT file. Only an .exe or .com is one spawn starts without a shell.
  const names = platform === "win32" && !paths.extname(name)
    ? (readPlatformEnv(env, "PATHEXT", platform) ?? ".COM;.EXE").split(";").map((ext) => ext.toLowerCase())
      .filter((ext) => ext === ".exe" || ext === ".com").map((ext) => name + ext)
    : [name];
  if (paths.isAbsolute(name)) {
    if (ops.isExecutable(name)) {
      try {
        return { ok: true, path: ops.realpath(name) };
      } catch (err) {
        return { ok: false, error: `could not resolve ${name}: ${(err as Error).message}` };
      }
    }
    return { ok: false, error: `'${name}' is not executable` };
  }
  const searchPath = readPlatformEnv(env, "PATH", platform) ?? "";
  const onPath = searchPath.split(paths.delimiter)
    .filter((dir) => paths.isAbsolute(dir))
    .flatMap((dir) => names.map((file) => paths.join(dir, file)))
    .find((candidate) => ops.isExecutable(candidate));
  if (!onPath) return { ok: false, error: `'${name}' was not found on PATH (${searchPath})` };
  let real: string;
  try {
    real = ops.realpath(onPath);
  } catch (err) {
    return { ok: false, error: `could not resolve ${onPath}: ${(err as Error).message}` };
  }
  if (nodePath.basename(real) !== "mise") return { ok: true, path: real };
  // A mise shim is a symlink to mise itself; ask mise for the tool it maps to.
  let target: string;
  try {
    target = ops.run(real, ["which", name], env);
  } catch (err) {
    return { ok: false, error: `${onPath} is a mise shim and 'mise which ${name}' failed: ${(err as Error).message}` };
  }
  if (!nodePath.isAbsolute(target) || !ops.isExecutable(target)) {
    return { ok: false, error: `${onPath} is a mise shim but 'mise which ${name}' returned no executable (${target || "empty"})` };
  }
  try {
    return { ok: true, path: ops.realpath(target) };
  } catch (err) {
    return { ok: false, error: `could not resolve ${target}: ${(err as Error).message}` };
  }
}

/** Enrich an actual CLI rejection, without guessing compatibility from a version
 * or from help (older Pi prints help before validating unknown long flags). */
export function piLaunchCapabilityError(
  command: string,
  trust: "approve" | "no-approve",
  line: string,
  readVersion: () => string,
): string | undefined {
  const diagnostic = stripVTControlCharacters(line);
  if (!/unknown options?:/i.test(diagnostic) || !/--(?:name|approve|no-approve)(?=[\s,.:]|$)/.test(diagnostic)) return;
  let version = "unknown version";
  try {
    const value = stripVTControlCharacters(readVersion()).trim();
    if (/^[0-9][A-Za-z0-9.+_-]{0,63}$/.test(value)) version = `version ${value}`;
  } catch { /* diagnostics only; never changes the child's outcome */ }
  return `Pi invoked as ${command} (${version}; exact executable path unknown) rejects the managed --name/--${trust} flags. Install the current @earendil-works/pi-coding-agent (npm install -g @earendil-works/pi-coding-agent) and check 'command -v pi' in this pane; an older Pi installation may be shadowing it.`;
}

function isPermanentPiRunRefusal(status: number, code?: string): boolean {
  if (![401, 403, 404, 409, 410].includes(status) || ["runner_hello_required", "runner_grant_pending", "runner_grant_unverified"].includes(code ?? "")) return false;
  return status === 401 || status === 403 || ["runner_grant_required", "runner_grant_revoked", "runner_grant_stale"].includes(code ?? "");
}

function runnerFrameBound(buffer: string): { limit: number; chars?: number } {
  const overhead = 64 * 1024;
  const fallback = { limit: 6 * 1024 * 1024 + overhead };
  if (!buffer.startsWith(": runner-frame-chars=") || !buffer.includes("\n")) return fallback;
  const header = /^: runner-frame-chars=([0-9]+)\n/.exec(buffer);
  const chars = header ? Number(header[1]) : NaN;
  if (!Number.isSafeInteger(chars) || chars < 1 || chars > Number.MAX_SAFE_INTEGER - overhead)
    throw new Error("Invalid channel frame size");
  return { limit: chars + overhead, chars };
}

/** How long a runner waits before it dials the daemon again after a failed attempt. The first wait stays short, so a
 *  healthy daemon is reached at once. Repeated failures double it up to a cap, and every wait is scaled by a random factor
 *  between 0.5 and 1.5, so runners that failed together don't redial together. It never gives up. (The doubling to a cap
 *  with a random factor follows the network connector's backoff.) */
export function runnerRedialDelayMs(failures: number, random: () => number = Math.random): number {
  const base = Math.min(RUNNER_REDIAL_MAX_MS, RUNNER_REDIAL_FIRST_MS * 2 ** Math.max(0, failures - 1));
  return Math.round(base * (0.5 + random()));
}
const RUNNER_REDIAL_FIRST_MS = 250, RUNNER_REDIAL_MAX_MS = 8_000;

/** Waits `ms`, or ends at once when `signal` aborts, with its timer cleared: a runner that's stopping doesn't sit out a
 *  backoff of up to 12 s, and no timer holds its exit. It never rejects. */
function waitUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, ms);
    const stop = () => { clearTimeout(timer); resolve(); };
    signal.addEventListener("abort", stop, { once: true });
  });
}

/** Pi's HTTP/SSE wire loop; it owns no native executor or durable receiver journal. */
export async function connectPiRunnerChannel(core: RunnerCore, endpoint: { baseUrl: string; token: string }, runId: string, signal: AbortSignal): Promise<void> {
  let retained = false, cursor = 0, failures = 0;
  while (!signal.aborted) {
    try {
      if (!core.isReady()) { await new Promise(resolve => setTimeout(resolve, 100)); continue; }
      const hello = await fetch(new URL("/api/activity/runner-channel", endpoint.baseUrl), { method: "POST", signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
        headers: { authorization: `Bearer ${endpoint.token}`, "content-type": "application/json" },
        body: JSON.stringify({ type: "hello", version: 1, runId, retained, capabilities: core.nativeChannelCapabilities() }) });
      if (!hello.ok) {
        const failure = await hello.json().catch(() => null) as { code?: string } | null;
        if (isPermanentPiRunRefusal(hello.status, failure?.code)) { core.quarantineManagedChannel(); return; }
        throw new Error("Channel handshake unavailable");
      }
      retained = true;
      const response = await fetch(new URL("/api/activity/runner-channel", endpoint.baseUrl), { signal,
        headers: { authorization: `Bearer ${endpoint.token}`, "Last-Event-ID": String(cursor) } });
      if (!response.ok) {
        const failure = await response.json().catch(() => null) as { code?: string } | null;
        if (isPermanentPiRunRefusal(response.status, failure?.code)) { core.quarantineManagedChannel(); return; }
        throw new Error("Channel subscription unavailable");
      }
      if (!response.body) throw new Error("Channel subscription unavailable");
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      try {
        for (;;) {
          const chunk = await reader.read(); if (chunk.done) break;
          failures = 0; // The stream delivers, so a later redial starts quick again.
          buffer += chunk.value.replace(/\r/g, "");
          let end: number;
          while ((end = buffer.indexOf("\n\n")) >= 0) {
            const bound = runnerFrameBound(buffer);
            if (end > bound.limit) throw new Error("Channel frame too large");
            const block = buffer.slice(0, end); buffer = buffer.slice(end + 2);
            const data = block.split("\n").filter(line => line.startsWith("data: ")).map(line => line.slice(6)).join("\n");
            if (bound.chars !== undefined && data.length !== bound.chars) throw new Error("Channel frame size mismatch");
            if (!data) continue;
            const frame = JSON.parse(data) as PiManagedRequest;
            if (frame.runId !== runId || !Number.isSafeInteger(frame.sequence) || frame.sequence < 1) throw new Error("Invalid channel frame");
            cursor = Math.max(cursor, frame.sequence);
            // Do not block reconnection on an ack whose response was lost; the core retains its acceptance promise.
            void core.acceptRunnerRequest(frame).catch(() => {});
          }
          if (buffer.length > runnerFrameBound(buffer).limit) throw new Error("Channel frame too large");
        }
      } finally { await reader.cancel().catch(() => {}); }
    } catch { /* Same live process/map reconnects; native writes never replay here. */ }
    if (!signal.aborted) await waitUnlessAborted(runnerRedialDelayMs(++failures), signal);
  }
}

async function postPiRunnerChannel(endpoint: { baseUrl: string; token: string }, body: Record<string, unknown>, signal: AbortSignal, onPermanentRunRefusal: () => void, onContinuation?: (line: string) => void): Promise<boolean> {
  let failures = 0;
  while (!signal.aborted) {
    try {
      const response = await fetch(new URL("/api/activity/runner-channel", endpoint.baseUrl), { method: "POST",
        signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]), headers: { authorization: `Bearer ${endpoint.token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
      if (response.ok) {
        if ((body.result as Record<string, unknown> | undefined)?.continuation) {
          const reply = await response.json().catch(() => null) as { continuation?: Record<string, unknown> } | null;
          if (reply?.continuation) onContinuation?.(`Native continuation: ${JSON.stringify(reply.continuation)}`);
        }
        return true;
      }
      const failure = await response.json().catch(() => null) as { code?: string } | null;
      if ([401, 403, 404, 409, 410].includes(response.status) && !["runner_hello_required", "runner_grant_pending", "runner_grant_unverified"].includes(failure?.code ?? "")) {
        if (isPermanentPiRunRefusal(response.status, failure?.code)) onPermanentRunRefusal();
        return false;
      }
    } catch { /* A lost response retries the saved receipt, never the native operation. */ }
    if (!signal.aborted) await waitUnlessAborted(runnerRedialDelayMs(++failures), signal);
  }
  return false;
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  let args: RunnerArgs;
  try {
    args = parseRunnerArgs(argv);
  } catch (err) {
    console.error(`${PI_RUNNER_ERROR_MARKER} ${(err as Error).message}`);
    process.exitCode = 2;
    return;
  }

  const runtime = args.runtime ?? "pi";
  const paths = piSeatPaths(args.stateRoot, args.sessionName);
  fs.mkdirSync(paths.agentDir, { recursive: true });
  fs.mkdirSync(paths.sessionsDir, { recursive: true });
  if (runtime === "pi") {
    try { preparePiAccount(paths.agentDir, args.accountHome); }
    catch (err) {
      // Say what actually failed: a login that isn't a managed link, a missing or unreadable file, or an I/O error.
      // Name the seat's own login file, and the declared account file when there is one.
      const seatAuth = JSON.stringify(nodePath.join(paths.agentDir, "auth.json"));
      const accountAuth = args.accountHome ? JSON.stringify(nodePath.join(args.accountHome, "auth.json")) : null;
      console.error(`${PI_RUNNER_ERROR_MARKER} Pi account preparation failed (seat login file ${seatAuth}${accountAuth && accountAuth !== seatAuth ? `, account file ${accountAuth}` : ""}): ${(err as Error).message}. Resolve that, then retry the account operation.`);
      process.exitCode = 2;
      return;
    }
  }

  const { catchUpSince } = prepareRunnerSidecar(
    {
      readFile: (p) => fs.readFileSync(p, "utf8"),
      writeFile: (p, c) => fs.writeFileSync(p, c),
      exists: (p) => fs.existsSync(p),
    },
    paths.runnerStatePath,
    args.launchId,
    !!args.sessionFile,
    () => new Date().toISOString(),
  );

  const endpoint = resolveActivityEndpoint(process.env);
  // A legacy install-token launch does not acquire run authority from inherited environment.
  // Preserve a bound credential's supplied claim so Core can refuse a stale or mismatched report.
  const runId = endpoint?.token.startsWith("oag_") ? process.env.OPENRIG_RUN_ID : undefined;
  const childEnv = buildPiChildEnv(process.env as Record<string, string | undefined>, {
    agentDir: paths.agentDir,
    sessionsDir: paths.sessionsDir,
    model: args.model,
    runtime,
    sessionName: args.sessionName,
    nodeId: process.env.OPENRIG_NODE_ID,
    openrigHome: process.env.OPENRIG_HOME,
    openrigUrl: endpoint?.baseUrl ?? process.env.OPENRIG_URL,
  });
  if (runtime === "pi" && args.accountHome && fs.lstatSync(nodePath.join(paths.agentDir, "auth.json"), { throwIfNoEntry: false })?.isSymbolicLink()) {
    // Only selected accounts load the Node compatibility shim; unrelated launches are unchanged.
    const preload = `--require=${JSON.stringify(nodePath.resolve(import.meta.dirname, "../../assets/pi-account-lock.cjs"))}`;
    const existing = childEnv.NODE_OPTIONS?.trim();
    childEnv.NODE_OPTIONS = existing ? `${existing} ${preload}` : preload;
  }
  const childArgs = buildPiChildArgs({
    sessionsDir: paths.sessionsDir,
    sessionName: args.sessionName,
    model: args.model,
    thinking: args.thinking,
    trust: args.trust,
    sessionFile: args.sessionFile,
    forkRef: args.forkRef,
    runtime,
  });

  if (runtime === "pi") {
    console.log(`[pi-runner] seat ${args.sessionName}: ${piCredentialNotice({
      model: args.model, agentDir: paths.agentDir, env: childEnv,
      readFile: (file) => {
        if (fs.statSync(file).size > 1024 * 1024) throw new Error("Unbounded metadata");
        return fs.readFileSync(file, "utf8");
      },
    })}`);
  }
  if (args.sessionFile) {
    // Pi takes a resumed session's folder from its header: after a seat moved, point it at the seat's folder.
    const notice = piSessionCwdNotice(alignPiSessionCwd({
      sessionFile: args.sessionFile, cwd: args.cwd, sessionsDir: paths.sessionsDir, rewrite: runtime === "pi",
    }), runtime);
    if (notice) console.log(notice);
  }
  console.log(`[${runtime}-runner] starting ${runtime} --mode rpc (seat ${args.sessionName})`);
  console.log(`[${runtime}-runner] send text normally; prefixes: "/followup <text>" queues after the turn, "/abort" cancels`);

  // OMP runs under a per-seat HOME, wrapped Pi launches hand the resolved
  // Pi binary to the wrapper, and a pi-rpc fork names its own executable
  // (--command), so a HOME-dependent launcher on PATH (a mise shim) is
  // resolved first with the runner's own environment. The lookup tries the
  // daemon's PATH first, so the seat runs the binary the daemon checked, then
  // the pane's. Unwrapped Pi found on neither stays bare "pi".
  const launchPath = process.env[PI_RUNNER_LAUNCH_PATH_ENV];
  const lookupEnv = launchPath
    ? { ...process.env, PATH: [launchPath, process.env.PATH].filter(Boolean).join(nodePath.delimiter) } : process.env;
  // Native Windows Pi and a pi-rpc harness name no bare program spawn can start (npm installs a .cmd), so they are always resolved.
  const windowsPi = process.platform === "win32" && runtime !== "omp";
  const mustResolve = Boolean(args.command || runtime === "omp" || args.launchWrapper?.length || windowsPi);
  let command: string = args.command ?? runtime;
  let commandPrefix: string[] = [];
  if (mustResolve || launchPath) {
    const resolved: { ok: true; path: string; prefix?: string[] } | { ok: false; error: string } = windowsPi
      ? resolveWindowsPiCommand(command, lookupEnv, args.cwd) : resolveRuntimeExecutable(command, lookupEnv);
    if (resolved.ok) {
      command = resolved.path;
      commandPrefix = resolved.prefix ?? [];
    }
    else if (mustResolve) {
      console.error(`[${runtime}-runner] ERROR launch: ${resolved.error}`);
      // Record the exit for this launch so the adapter fails it now instead
      // of waiting out its readiness timeout. The durable cursor survives.
      const at = new Date().toISOString();
      try {
        const pending = parsePiRunnerState(fs.readFileSync(paths.runnerStatePath, "utf8"));
        const exitedState: PiRunnerState = { ready: false, launchId: args.launchId, lastEntryId: pending?.lastEntryId, updatedAt: at, exited: { code: 127, at } };
        writePiRunnerSidecar(paths.runnerStatePath, exitedState);
      } catch { /* the pane ERROR marker still fails readiness */ }
      process.exitCode = 127;
      return;
    }
  }

  // OPR.0.7.0.2 K4: OpenRouter's charge, looked up with the key this runner forwarded to Pi, only for requests whose
  // credential is established as that key by the observations before and after them.
  const readMetadata = (file: string): string => {
    if (fs.statSync(file).size > 1024 * 1024) throw new Error("Unbounded metadata");
    return fs.readFileSync(file, "utf8");
  };
  const credentialEvidence = (): PiCredentialEvidence => piCredentialEvidence({
    agentDir: paths.agentDir, cwd: args.cwd, env: childEnv, now: () => Date.now(), readFile: readMetadata,
    statId: (file) => {
      try { const st = fs.statSync(file); return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`; }
      catch (error) { if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return "absent"; throw error; }
    },
    listDir: (dir) => {
      try { return fs.readdirSync(dir); }
      catch (error) { if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return []; throw error; }
    },
  });
  // Observed before Pi is spawned, so whatever Pi loads at its start was there for this observation to see
  // (or was added after it, and is then seen by the next one).
  const launchCredentialEvidence = args.openRouterCharge === true && runtime === "pi" ? credentialEvidence() : undefined;

  const spawnFile = args.launchWrapper?.length ? args.launchWrapper[0]! : command;
  const spawnArgs = args.launchWrapper?.length ? [...args.launchWrapper.slice(1), command, ...commandPrefix, ...childArgs] : [...commandPrefix, ...childArgs];
  const child = spawn(spawnFile, spawnArgs, {
    cwd: args.cwd,
    env: childEnv,
    stdio: ["pipe", "pipe", "pipe"],
  });

  // The child may close its pipe before the first RPC write completes.
  child.stdin.on("error", () => { /* spawn/exit handlers own the diagnosis */ });

  const pane = createPaneCompositor(process.stdout);
  // Diagnostics stay in the transcript — the pane's readiness probe greps it, and people
  // and agents read the history there; the status line only pins the latest copy.
  const paneDiag = (text: string) => {
    pane.line(text);
    pane.diagnostic(text);
  };

  const chargeLookup = new OpenRouterChargeLookup({
    fetchGeneration: openRouterGenerationFetcher(() => childEnv["OPENROUTER_API_KEY"]),
    postCharges: async (piSessionId, charges) => {
      if (!endpoint || typeof fetch !== "function") return false;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3000);
      return fetch(new URL("/api/activity/pi-usage-charges", endpoint.baseUrl).toString(), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${endpoint.token}` },
        body: JSON.stringify({ sessionName: args.sessionName, nodeId: process.env.OPENRIG_NODE_ID, piSessionId, charges }),
        signal: controller.signal,
      }).then(async (res) => {
        if (!res.ok) return false as const;
        const reply = await res.json().catch(() => null) as { acknowledged?: unknown } | null;
        return new Set(Array.isArray(reply?.acknowledged) ? reply.acknowledged.filter((id): id is string => typeof id === "string") : []);
      }, () => false as const).finally(() => clearTimeout(timeout));
    },
    schedule: (fn, ms) => { setTimeout(fn, ms).unref(); },
    notice: (line) => { paneDiag(line); },
  });

  // One activity post at a time: the daemon reads its newest record by arrival, so a beat still in flight when a turn
  // starts must not land after the turn's first post. Each post's own 1.5 s timeout bounds the wait behind it.
  const postInOrder = inOrder((payload: Record<string, unknown>): Promise<Record<string, unknown> | null> => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 1500);
    return fetch(new URL("/api/activity/hooks", endpoint!.baseUrl).toString(), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${endpoint!.token}` },
      body: JSON.stringify(payload),
      signal: controller.signal,
    })
      .then(async (response) => {
        if (response.ok) return await response.json() as Record<string, unknown>;
        if (payload.eventFamily !== "turn_result" || response.status < 400 || response.status >= 500) return null;
        const reply: unknown = await response.json();
        return reply && typeof reply === "object" && "code" in reply && typeof reply.code === "string"
          ? { turnResultRefusal: { status: response.status, code: reply.code } } : null;
      })
      .catch(() => null)
      .finally(() => clearTimeout(timeout));
  });

  let recoveryPort: number | undefined;
  const withRecovery = (state: PiRunnerState): PiRunnerState =>
    ({ ...state, ...(recoveryPort && child.pid ? { recovery: { port: recoveryPort, pid: process.pid, childPid: child.pid } } : {}) });
  const nativePosts = new AbortController(), nativeStream = new AbortController();
  child.once("exit", () => { nativeStream.abort(); setTimeout(() => nativePosts.abort(), 2000).unref(); });
  child.once("error", () => { nativeStream.abort(); nativePosts.abort(); });
  const io: RunnerIo = {
    ...(endpoint && runId ? { postRunner: (body: Record<string, unknown>) => postPiRunnerChannel(endpoint, body, nativePosts.signal, () => core.quarantineManagedChannel(), paneDiag) } : {}),
    ...(runtime === "pi" && endpoint && runId ? { withdrawNativeTurn: async (body: Record<string, unknown>) => {
        try {
          const response = await fetch(`${endpoint.baseUrl}/api/activity/runner-channel`, { method: "POST", signal: AbortSignal.timeout(3000),
            headers: { authorization: `Bearer ${endpoint.token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
          if (!response.ok) {
            const failure = await response.json().catch(() => null) as { code?: string } | null;
            if (isPermanentPiRunRefusal(response.status, failure?.code)) core.quarantineManagedChannel();
            return null;
          }
          return (await response.json() as { withdrawal?: { confirmed: boolean; notThisTurn?: boolean } }).withdrawal ?? null;
        } catch { return null; }
      } } : {}),

    sendRpc: (cmd) => {
      try { child.stdin.write(`${JSON.stringify(cmd)}\n`); } catch { /* exit handler reports */ }
    },
    mirrorLine: (line) => pane.line(line),
    mirrorAppend: (text) => pane.transcript(text),
    diagnostic: (text) => pane.diagnostic(text),
    status: (text) => pane.status(text),
    clearStatus: () => pane.clearStatus(),
    postActivity: (payload) => {
      if (!endpoint || typeof fetch !== "function") return;
      const result = postInOrder(payload).catch(() => null);
      // Recovery also needs a fresh acknowledgement for legacy Pi launches.
      return result;
    },
    writeSidecar: (state) => {
      try {
        writePiRunnerSidecar(paths.runnerStatePath, withRecovery(state), core.isStopping);
      } catch { /* best-effort; adapter falls back to pane markers */ }
    },
    now: () => new Date().toISOString(),
    stopChild: () => { child.kill(); },
    sessionFileExists: (path) => fs.existsSync(path),
    postUsageFacts: async (payload) => {
      if (!endpoint || typeof fetch !== "function") return false;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3000);
      return fetch(new URL("/api/activity/pi-usage", endpoint.baseUrl).toString(), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${endpoint.token}` },
        body: JSON.stringify(payload),
        signal: controller.signal,
      }).then(async (res) => {
        if (!res.ok) return false;
        const reply = await res.json().catch(() => null) as { charged?: unknown } | null;
        return { charged: Array.isArray(reply?.charged) ? reply.charged.filter((id): id is string => typeof id === "string") : [] };
      }, () => false /* best-effort: a later refresh re-sends what wasn't stored */).finally(() => clearTimeout(timeout));
    },
    ...(args.openRouterCharge === true && runtime === "pi" ? {
      enqueueChargeLookups: (piSessionId: string, items: Array<{ fact: PiUsageFact; provenance: ChargeProvenance }>, charged: ReadonlySet<string>) =>
        chargeLookup.enqueue(piSessionId, items, charged),
      credentialEvidence,
    } : {}),
    readFirstLine: (path) => {
      try {
        const fd = fs.openSync(path, "r");
        try {
          const buffer = Buffer.alloc(8192);
          const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
          const text = buffer.subarray(0, read).toString("utf8");
          const end = text.indexOf("\n");
          return end >= 0 ? text.slice(0, end) : null;
        } finally { fs.closeSync(fd); }
      } catch { return null; }
    },
    readSessionEntryIds: (path) => readPiSessionEntryIds(path),
    readLastEntryId: (path) => readSessionTailEntryId(path),
  };

  const core = new RunnerCore(io, {
    sessionName: args.sessionName, nodeId: process.env.OPENRIG_NODE_ID, launchId: args.launchId,
    // Carry the emitting tenure; never infer it from a later daemon read or Pi event.
    generation: process.env.OPENRIG_OCCUPANT_GENERATION,
    runId: runId,
  }, { origin: args.sessionFile ? "resume" : args.forkRef ? "fork" : "fresh", catchUpSince, runtime, usageFacts: args.usageFacts === true, openRouterCharge: args.openRouterCharge === true, launchCredentialEvidence,
    requestedSessionFile: args.sessionFile, model: args.model, thinking: args.thinking });

  if (endpoint && runId)
    void connectPiRunnerChannel(core, endpoint, runId, nativeStream.signal);

  // A loopback endpoint for a bounded, read-only RPC proof. Failure leaves ordinary launch usable;
  // recovery then reports that this runner cannot provide the proof.
  if (runtime === "pi" || runtime === "omp") {
    void startPiRecoveryServer(args.launchId, (sessionFile) => core.verifyRecovery(sessionFile)).then((server) => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) { server.close(); return; }
      recoveryPort = server.port;
      child.once("exit", () => server.close());
      child.once("error", () => server.close());
      try {
        const state = parsePiRunnerState(fs.readFileSync(paths.runnerStatePath, "utf8"));
        if (state?.launchId === args.launchId) io.writeSidecar(state);
      } catch { /* the next sidecar write publishes it */ }
    }).catch(() => {});
  }

  let transportUp = runtime !== "omp";
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    if (runtime === "omp" && !core.isReady()) {
      try {
        const frame = JSON.parse(line) as { type?: string };
        if (frame.type === "ready") {
          transportUp = true;
          core.start(frame as Record<string, unknown>);
        }
      } catch { /* surface non-JSON stdout through the core */ }
    }
    core.handlePiLine(line);
  });
  // Re-deliver managed run identity after pending activation/cutover, and OMP and Pi identity until their file is kept.
  const identityRetry = runtime === "omp" || runtime === "pi" || runId ? setInterval(() => core.retrySessionIdentity(), IDENTITY_RETRY_MS) : undefined;
  identityRetry?.unref();
  const heartbeatTimer = startHeartbeatTimer(core, runtime);
  // The last few stderr lines, so an OMP that exits during startup is
  // reported with its own words in the error, not only above it.
  const stderrTail: string[] = [];
  let reportedPiCapability = false;
  readline.createInterface({ input: child.stderr }).on("line", (line) => {
    if (!line.trim()) return;
    paneDiag(`[${runtime}:err] ${line}`);
    stderrTail.push(line.length > OMP_STDERR_TAIL_CHARS ? `${line.slice(0, OMP_STDERR_TAIL_CHARS)}...` : line);
    if (stderrTail.length > OMP_STDERR_TAIL_LINES) stderrTail.shift();
    if (runtime === "pi" && !core.isReady() && !reportedPiCapability) {
      const detail = piLaunchCapabilityError(command, args.trust, line, () => {
        if (args.launchWrapper?.length) return "";
        const version = spawnSync(command, [...commandPrefix, "--version"], { cwd: args.cwd, env: childEnv, encoding: "utf8",
          timeout: 3000, killSignal: "SIGKILL", maxBuffer: 4096, stdio: ["ignore", "pipe", "pipe"] });
        if (version.error || version.status !== 0) return "";
        // Older Pi redirects even --version to stderr when stdout is a pipe.
        return version.stdout.trim() || version.stderr.trim();
      });
      if (detail) {
        reportedPiCapability = true;
        paneDiag(`[pi-runner] ${detail}`);
      }
    }
  });
  const input = createRunnerInput(process.stdin, process.stdout, (block) => core.handleUserBlock(block), pane);

  if (runtime === "pi") {
    child.on("error", (err) => {
      paneDiag(`${PI_RUNNER_ERROR_MARKER} failed to spawn ${args.launchWrapper?.length ? `launch_wrapper (${spawnFile})` : (args.command ?? "pi")}: ${err.message}`);
    });
    installPiStop({
      core, input: process.stdin, output: process.stdout, child, signals: process,
      clock: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (timer) => clearTimeout(timer as NodeJS.Timeout) },
      write: (state) => writePiRunnerFinalSidecar(paths.runnerStatePath, withRecovery(state)),
      onStop: () => { nativeStream.abort(); input.close(); },
      end: (code, now) => {
        if (now) process.exit(code);
        process.exitCode = code;
        // Posts already on their way finish; a pane or a pipe still held open doesn't keep the runner.
        process.stdin.destroy();
        child.stdout.destroy();
        setTimeout(() => process.exit(code), 3000).unref();
      },
    });
    // readline passes its input's errors on; the stop owns them.
    input.on("error", () => {});
    core.start();
    return;
  }

  if (runtime !== "omp") {
    child.on("error", (err) => {
      paneDiag(`${PI_RUNNER_ERROR_MARKER} failed to spawn ${args.launchWrapper?.length ? `launch_wrapper (${spawnFile})` : (args.command ?? "pi")}: ${err.message}`);
      const code = (err as NodeJS.ErrnoException).code === "ENOENT" ? 127 : 1;
      core.handlePiExit(code);
      input.close();
      process.exitCode = code;
    });
    child.on("exit", (code) => {
      core.handlePiExit(code);
      input.close();
      process.exitCode = code ?? 1;
    });
    core.start();
    return;
  }

  // OMP: one exit record per launch. When the RPC session never became
  // resumable, say which startup phase OMP reached and how it exited, and
  // show its own last output; the runner does not know why OMP stopped.
  let exited = false;
  const recordExit = (code: number | null, signal?: NodeJS.Signals | null): void => {
    if (exited) return;
    exited = true;
    clearInterval(identityRetry);
    heartbeatTimer.stop();
    if (!core.isReady()) {
      const how = signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
      const output = stderrTail.length > 0 ? ` Its last output: ${stderrTail.join(" | ")}` : " It printed nothing on stderr.";
      paneDiag(transportUp
        ? "[omp-runner] ERROR OMP did not establish a resumable RPC session. Authenticate this isolated seat using HOME=<seat-root> PI_CODING_AGENT_DIR=<seat-root>/agent omp and /login, or provide its declared model provider key in the OpenRig daemon environment. Default OMP credentials are not shared."
        : `[omp-runner] ERROR OMP exited during startup, before its RPC transport started (${command}, ${how}).${output}`);
    }
    core.handlePiExit(code);
    input.close();
    process.exitCode = code ?? 1;
  };
  child.on("error", (err) => {
    paneDiag(`[omp-runner] ERROR failed to spawn omp: ${err.message}`);
    recordExit(null);
  });
  // "close" fires once OMP's stdio is drained, so its stderr is in the tail
  // before the exit is reported. A child that inherited OMP's stdio (an LSP
  // or MCP server) can hold "close" open, so "exit" also records the exit
  // after a short grace period; recordExit runs once, whichever comes first.
  child.on("close", (code, signal) => recordExit(code, signal));
  child.on("exit", (code, signal) => { setTimeout(() => recordExit(code, signal), OMP_EXIT_GRACE_MS).unref(); });
}

/** Stderr lines kept for an OMP startup failure report, and their length cap. */
const OMP_STDERR_TAIL_LINES = 5;
const OMP_STDERR_TAIL_CHARS = 300;
/** How long after OMP's own exit to wait for its stderr to drain. */
const OMP_EXIT_GRACE_MS = 1_000;

// Compiled-entry guard: run main() only when executed directly (not imported
// by tests). import.meta.url === file URL of process.argv[1] when direct.
const invokedDirectly = (() => {
  try {
    const entry = process.argv[1];
    if (!entry) return false;
    // pathToFileURL handles percent-encoding (spaces etc.) the way
    // import.meta.url does — a hand-built `file://${path}` string does not.
    return import.meta.url === pathToFileURL(nodePath.resolve(entry)).href;
  } catch {
    return false;
  }
})();
if (invokedDirectly) {
  void main();
}
