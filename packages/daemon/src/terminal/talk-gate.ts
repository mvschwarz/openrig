import { composerShellMode, findComposerInputLineIndex, readComposerPromptLine } from "../domain/composer-prompts.js";
import { claudeFrameClose } from "../domain/session-transport.js";
import type { TerminalInputMessage } from "./TerminalSessionBroker.js";

// Talk: the agent terminal's default. A person types to the agent and it answers. What a terminal can do beyond that is the owner's
// switch (Full terminal), because neither harness can lock it: a line starting with "!" runs as the person's own shell command in Claude
// Code and in Codex (no approval, no sandbox on a Mac, no hook sees it), and leaving the agent leaves the shell it was started in.
// So in Talk, before a key reaches the pane:
//   - a "!" that would start a line is refused, so shell mode never opens; and Enter is refused while the screen shows shell mode (a
//     "!" line brought back from history);
//   - keys that leave or suspend the agent (Ctrl-D, Ctrl-Z, Ctrl-\, a "/exit" or "/quit" line, a Ctrl-C that would quit it) are refused;
//     Ctrl-C and Esc pass otherwise, they stop the agent's work;
//   - when the pane's foreground program is a shell (a plain terminal, or an agent that has quit), nothing is typed: view-only.
// Each refusal is one line to this viewer, never silent. Full terminal passes everything, as before.

export type TerminalMode = "talk" | "full";

/** A pane's foreground program that is a shell, not an agent (tmux's pane_current_command; a login shell reads "-zsh"). Windows' own shells
 *  too, as psmux reports them (cmd.exe, powershell.exe, pwsh.exe: CodeRabbit on #5770; psmux.ts already reads cmd and powershell as shells). */
const SHELL = /^-?(sh|bash|zsh|fish|dash|ksh|mksh|tcsh|csh|ash|nu|pwsh|powershell|cmd|login)$/;
/** The command's own name: its path and a Windows ".exe" left off, any case. */
const commandName = (fg: string) => (fg.trim().split(/[\\/]/).pop() ?? "").replace(/\.exe$/i, "").toLowerCase();

// The words a person sees. <machine> is this machine's name as a person knows it (thisMachineName), else "this machine".
export const TALK_WORDS = Object.freeze({
  bang: (machine: string) => `Talk doesn't send lines that start with ! (they'd run on ${machine} directly). Switch to Full terminal to run it.`,
  leave: (key: string) => `Talk doesn't send ${key}, which would leave a command line behind. Switch to Full terminal if you mean it.`,
  quit: "The agent has quit, so this is now a plain command line. Restart it to talk to it again, or switch to Full terminal to type.",
  plain: "A plain terminal is view-only in Talk. Full terminal lets you type.",
  // What's in front, said in Full terminal: typing goes through there, so there's nothing to switch to.
  quitFull: "The agent has quit, so this is now a plain command line. Restart it to talk to it again.",
  plainFull: "This is a plain command line.",
  unread: "Talk couldn't read yet what's running in this terminal, so it didn't send that. Try again in a moment, or switch to Full terminal.",
  unchecked: "Talk couldn't check that line before it ran, so none of it was sent. Send it one key at a time, or switch to Full terminal.",
  // After a refusal at Enter (decision.clear): what was typed on that line was in the agent's input, where the next message would join it.
  cleared: (text: string) => `That line is cleared from the agent's input: "${quoteLine(text)}". If you meant it as a message, send it again from Full terminal.`,
  notCleared: (text: string | null) => `That line may still be in the agent's input${text ? `: "${quoteLine(text)}"` : ""}, and the next message would be added to it. Clear it (Ctrl-U) before anything else is sent.`,
  changed: (text: string | null) => `The agent's input holds something else now${text ? `: "${quoteLine(text)}"` : ""}, so Talk left it as it is. The next message would be added to it.`,
  // Another viewer wrote to the pane during the cleanup (or just before it): Talk stopped rather than clear over their input.
  interrupted: (text: string | null) => `Someone else typed into the agent's input while Talk was clearing that line, so Talk stopped${text ? `: it may still hold "${quoteLine(text)}"` : ""}. Clear it (Ctrl-U) before anything else is sent.`,
  // The refused line was read from the agent's input, not typed here (a reconnect, history, another viewer, shell mode): never cleared.
  untyped: (text: string | null) => `The agent's input holds a line that wasn't typed here${text ? `: "${quoteLine(text)}"` : ""}, so Talk left it as it is. The next message would be added to it.`,
});
/** A line as the notice quotes it: one line, at most 120 characters. */
const quoteLine = (text: string): string => { const one = text.replace(/\s*\n\s*/g, " / ").trim(); return one.length > 120 ? `${one.slice(0, 119)}…` : one; };
/** What clear() did: cleared (the input read empty after it, with what was removed), or left as it is and why: the input couldn't be read
 *  ("unread"), or it held something other than the refused line ("changed"). */
export type TalkClear = { cleared: true; text: string } | { cleared: false; left: "unread" | "changed" | "interrupted"; text: string | null; untyped?: true };
/** The sentence a clear adds to its refusal. */
export const clearLine = (c: TalkClear): string => c.cleared ? TALK_WORDS.cleared(c.text)
  : c.left === "changed" ? (c.untyped ? TALK_WORDS.untyped(c.text) : TALK_WORDS.changed(c.text))
  : c.left === "interrupted" ? TALK_WORDS.interrupted(c.text) : TALK_WORDS.notCleared(c.text);
/** The line a refusal shows in the viewer's terminal. */
export const talkLine = (d: { why: TalkWhy; key?: string }, machine: string): string =>
  d.why === "bang" ? TALK_WORDS.bang(machine) : d.why === "leave" ? TALK_WORDS.leave(d.key ?? "that key") : TALK_WORDS[d.why];

export interface TalkProbe {
  /** The pane's foreground program, or null when it can't be read. */
  foreground(): Promise<string | null>;
  /** The pane's visible screen, or null when it can't be read. */
  screen(): Promise<string | null>;
  /** The agent's composer input as Core's composer reader sees it (session-transport inspectComposerInput: the input box at the cursor,
   *  a dim suggestion left out): "" when it's empty, its text, or null when it can't be read. Optional: without it, "unknown". With the
   *  text, `at` is where the cursor sits in it (where typing lands), or null when that can't be read; a bare string is the text alone. */
  composer?(): Promise<string | { text: string; at: number | null } | null>;
  /** When the pane last wrote output to this viewer on its own (ms, the broker's stream; OutputClock leaves out the echo of this viewer's
   *  own input), or null when unknown. Optional: a Codex answer streaming draws no "esc to interrupt" row after its first moments, so
   *  recent output is how Talk knows it's working. */
  lastOutputAt?(): number | null;
}

export type TalkWhy = "bang" | "leave" | "quit" | "plain" | "unread" | "unchecked";
/** quiet: the rest of a line already refused (its line is still showing), so the viewer isn't told again in the terminal itself. */
/** clear: the refusal came at Enter, so what was typed on that line is in the agent's input still; the socket clears it (clear()), since
 *  the next message delivered to the agent would be typed onto it and submitted with it (a "!" line run as shell commands). */
export type TalkDecision = { ok: true } | { ok: false; why: TalkWhy; key?: string; quiet?: boolean; clear?: true };

const ENTER = new Set(["Enter", "C-m", "KPEnter"]);
const LEAVE_KEYS = new Map([["C-d", "Ctrl-D"], ["C-z", "Ctrl-Z"], ["C-\\", "Ctrl-\\"]]);
/** tmux's key names that Talk reads as keys. Any other key string, tmux's send-keys (without -l) types literally, so Talk judges it as text. */
const KEY_NAME = /^(Enter|KPEnter|BSpace|Tab|BTab|Escape|Up|Down|Left|Right|Home|End|PageUp|PageDown|PPage|NPage|PgUp|PgDn|IC|DC|Insert|Delete|F([1-9]|1[0-9]|20)|KP[A-Za-z0-9*+./-]+|[CMS]-.+)$/;
/** One spelling per key: tmux also takes "^D" for C-d, and C-D for C-d. */
function keyName(k: string): string {
  const caret = /^\^(.)$/.exec(k);
  const name = caret ? `C-${caret[1]!}` : k;
  return /^C-[A-Z]$/.test(name) ? name.toLowerCase().replace(/^c-/, "C-") : name;
}
const LEAVE_CHARS = new Map([["\x04", "Ctrl-D"], ["\x1a", "Ctrl-Z"], ["\x1c", "Ctrl-\\"]]);
const LEAVE_LINES = ["/exit", "/quit"];
/**
 * The leave command a line would run at Enter, or null: the whole line is /exit or /quit, nothing else. A message that starts with one
 * ("/exit is broken, look at…", "/e see above", "/q about the build") is a person's words and goes. A bare prefix ("/exi") goes too,
 * except where Claude Code's slash menu has /exit or /quit highlighted under the box: Enter runs that row, so it's refused (menuPick).
 */
export function leaveCommand(text: string): string | null {
  // Spelled any case, or with a full-width slash, it's the same command to a person (and maybe to a harness).
  const cmd = text.trim().replace(/^\uff0f/, "/").toLowerCase();
  return LEAVE_LINES.find((l) => l === cmd) ?? null;
}
/** The harness is waiting for a second Ctrl-C to quit: Claude Code says "Press Ctrl-C again to exit" under its box, Codex "ctrl + c
 *  again to quit". Then the next Ctrl-C leaves the agent, so Talk holds it back. */
const EXIT_ARMED = /ctrl\s*[-+]?\s*c\s+again\s+to\s+(exit|quit)/i;
const SECOND_CTRL_C = "a second Ctrl-C";
/** Output this recent means the agent is writing (an answer streaming): a Ctrl-C then stops it, never quits it. */
const WRITING_MS = 1500;
/** Output this soon after one of this viewer's own frames is the pane answering it (the echo of a key, the redraw after a Ctrl-C clears a
 *  draft, a scroll or the seed at open), not the agent writing. */
const ECHO_MS = 500;

/** clear()'s send through the pane's input queue (TerminalSessionBroker.inputIf), for the viewer `source`, from `mark`: the broker's write
 *  count when this viewer's refused line began, before its first keystroke. Cleanup's authority is that draft being this viewer's alone:
 *  each key is written only while no other viewer has written to the pane since the mark, however long ago and whether or not it's drawn
 *  (a write succeeds before the harness redraws it, so the screen can't say another viewer's edit is there; no timer decides it). Then it
 *  checks the input still holds what's being removed, in the key's own queue slot. Another viewer's write ends the cleanup ("interrupted"):
 *  Talk stops rather than clear over their input, and holds nobody's typing. */
export function brokerCleanupSend(broker: { inputIf(msg: { type: "keys"; keys: string[] }, check: (() => Promise<boolean>) | null, generation?: number, source?: string): Promise<boolean>;
  foreignWriteSince(source: string, mark: number): boolean }, source: string, mark: number,
  generation?: number): (keys: string[], stillOurs?: () => Promise<boolean>) => Promise<boolean | "interrupted"> {
  const foreign = () => broker.foreignWriteSince(source, mark);
  return async (keys, stillOurs) => {
    let interrupted = false;
    const written = await broker.inputIf({ type: "keys", keys }, async () => {
      if (foreign()) { interrupted = true; return false; }
      return stillOurs ? stillOurs() : true;
    }, generation, source);
    return interrupted ? "interrupted" : written;
  };
}

/** When the pane last wrote on its own, for TalkProbe.lastOutputAt: output that isn't within ECHO_MS of this viewer's own input. Another
 *  viewer's typing still counts as writing; that only lets a Ctrl-C through, as before this check. */
export class OutputClock {
  private inAt = 0;
  private outAt = 0;
  private open = false;
  constructor(private readonly now: () => number = Date.now) {}
  /** The socket is attached: what came before (the seed screen) answered the opening, and isn't counted. */
  opened(): void { this.open = true; this.inAt = this.now(); }
  /** This viewer did something the pane answers: a key or text frame (passed or refused), a scroll. */
  input(): void { this.inAt = this.now(); }
  /** The pane wrote to this viewer. */
  output(): void { const t = this.now(); if (this.open && t - this.inAt >= ECHO_MS) this.outAt = t; }
  last(): number | null { return this.outAt > 0 ? this.outAt : null; }
}
/** A Ctrl-C this soon after one that passed, at an idle prompt, is the harness's quit (before its "again to exit" line is even drawn). */
const SECOND_CTRL_C_MS = 1000;
/** The harness is working (Ctrl-C there stops the work): Claude Code and Codex both say "esc to interrupt" while they run. */
const WORKING = /esc to interrupt/i;
/** The text on the screen's composer prompt row ("❯ …" or Codex's "› …"), read plainly: Core's composer reader gives up while Claude
 *  Code's slash menu is open under the box (it pushes the footer away), which is exactly when "/exit" is on that row. */
function promptRowText(screen: string | null): string | null {
  if (!screen) return null;
  const lines = screen.replace(/\s+$/, "").split("\n");
  const i = findComposerInputLineIndex(lines);
  const row = i < 0 ? null : readComposerPromptLine(lines[i]!);
  return row ? row.text : null;
}
/** What Enter runs while Claude Code's slash menu is open under the box: its highlighted row ("  ❯ /exit   Exit the CLI"), which Enter picks
 *  over what was typed ("/exi"). null when no menu row is highlighted. */
function menuPick(screen: string | null): string | null {
  if (!screen) return null;
  // Its rows sit indented under the current box, below its prompt row ("❯ /exi", at the margin, so it's never taken for one). Only that
  // region counts: an indented "❯ /exit" in the agent's output above the box (an answer quoting the menu) isn't a live menu.
  const lines = screen.replace(/\s+$/, "").split("\n");
  // The box's prompt row is the last one at the margin (the menu's own rows are indented, so findComposerInputLineIndex, which trims, would
  // take the highlighted one for it).
  let input = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (/^[❯›](\s|$)/.test(lines[i]!)) { input = i; break; }
  if (input < 0) return null;
  // The menu is under the box, past its closing rule: the rows between the prompt row and that rule are the draft's own lines (a quoted
  // "❯ /exit" in a draft of several lines is words). The closing rule is Core's own reader's: a rule aligned with the prompt row, so a
  // separator copied into the draft (indented like its continuation rows) isn't it. No closing rule: no menu is read, and Enter goes.
  const close = claudeFrameClose(lines, input, 0, lines.length);
  if (close < 0) return null;
  for (const l of lines.slice(close + 1, close + 21)) {
    const m = /^\s{2,}❯\s+(\/\S+)/.exec(l);
    if (m) return m[1]!;
  }
  return null;
}
/** Keys (and the same as text) that empty the composer's line: Ctrl-C, Ctrl-U. They pass, and end a held line. (A single Esc doesn't
 *  empty Claude Code's draft: it ends a held line, and the line after it is unknown.) */
const CLEAR_KEYS = new Set(["C-c", "C-u"]);
const CLEAR_CHARS = new Set(["\x03", "\x15"]);
/** xterm wraps a paste in these (bracketed paste). Inside one, a newline is part of the paste, never Enter, so only the paste's first
 *  character can start shell mode. */
const PASTE = /\x1b\[200~([\s\S]*?)(?:\x1b\[201~|$)/g;
const PASTE_END = /\x1b\[201~/g;
/** The terminal's focus reports (xterm answers a focus change with these when the agent turns focus events on, as Codex and Claude Code
 *  do). They aren't typing: they pass to the pane and leave this viewer's line as it was. */
const FOCUS_REPORT = /\x1b\[[IO]/g;
/** What one frame holds, in order: a key by tmux name, one typed character, or one bracketed paste. */
type Token = { k: string } | { c: string } | { paste: string };
const isEnter = (t: Token) => ("k" in t && ENTER.has(t.k)) || ("c" in t && (t.c === "\r" || t.c === "\n"));

/**
 * One viewer's Talk gate. It keeps the line typed since the last Enter (what this viewer typed, not the agent's whole composer), so a
 * "!" can be refused as it would start a line, and a "/exit" line at its Enter. Keys that move through history make that line unknown;
 * then the composer's line is read from the screen.
 *
 * A refused "!" holds the rest of its line: what's typed after it is refused too, until Enter, Ctrl-U, Ctrl-C or Esc ends it (the Enter
 * itself is swallowed). Otherwise the rest ("touch /tmp/x") would reach the agent as an ordinary request, and it could run it.
 */
export class TalkGate {
  /** The line typed since the last Enter; null when it can't be known (history, cursor moves). */
  private line: string | null = "";
  /** A refused "!" is holding the rest of this line. */
  private held = false;
  /** The line the last refusal at Enter judged, as it was typed or read (null when it couldn't be known), and whether it was read from the
   *  agent's input (so it's there whatever this viewer typed: a reconnect, history, another viewer). clear() removes only that line. */
  private refused: string | null = null;
  private refusedFromInput = false;
  /** This socket saw an agent in front of the pane: a shell there later means the agent quit (else it's a plain terminal). */
  private sawAgent = false;
  /** Whether this viewer's line is known empty, nothing held: its next keystroke starts a line (the socket marks the pane's write count
   *  there, as cleanup's authority). */
  lineIsEmpty(): boolean { return this.line === "" && !this.held; }
  /** When this viewer's last Ctrl-C passed. */
  private ctrlCAt = 0;
  /** What was last read in front of the pane: a read that fails (tmux stalled under load) keeps it, so a shell in front stays view-only. */
  private lastFront: { shell: true; why: "quit" | "plain" } | { shell: false } | null = null;
  /** The agent in front is Codex (its pane command): one Ctrl-C at its idle, empty composer quits it, with no "again to quit" step. */
  private codex = false;

  constructor(private readonly probe: TalkProbe, private readonly now: () => number = Date.now) {}

  /** What's in front of the pane now: "shell" (view-only in Talk; why says quit or plain), "agent", or null when unreadable. */
  async front(): Promise<{ shell: true; why: "quit" | "plain" | "unread" } | { shell: false }> {
    const fg = await this.probe.foreground().catch(() => null);
    // Unreadable: keep the last reading. With none yet, Talk can't know a shell isn't in front, so it sends nothing until one read works.
    if (!fg) return this.lastFront ?? { shell: true, why: "unread" };
    if (SHELL.test(commandName(fg))) return (this.lastFront = { shell: true, why: this.sawAgent ? "quit" : "plain" });
    this.sawAgent = true;
    this.codex = /(^|\/)codex(\.exe)?$/i.test(fg.trim());
    return (this.lastFront = { shell: false });
  }

  /** Input went to the pane without Talk (Full terminal): what this viewer typed, and a held "!" line, no longer describe the composer, so
   *  the line is unknown (read from the screen at the next Enter) and nothing is held (CodeRabbit on #5770). */
  bypassed(): void { this.line = null; this.held = false; }

  async admit(msg: TerminalInputMessage): Promise<TalkDecision> {
    const f = await this.front();
    if (f.shell) return { ok: false, why: f.why };
    return msg.type === "keys" ? this.keys(msg.keys) : this.text(msg.text);
  }

  private async screen(): Promise<string | null> { return this.probe.screen().catch(() => null); }
  /** The composer as read, untrimmed, with its cursor (null when that can't be read). */
  private async composerRead(): Promise<{ text: string; at: number | null } | null> {
    const t = await (this.probe.composer?.() ?? Promise.resolve(null)).catch(() => null);
    if (t === null || t === undefined) return null;
    if (typeof t === "string") return { text: t, at: null };
    const at = Number.isInteger(t.at) && t.at! >= 0 && t.at! <= t.text.length ? t.at : null;
    return { text: String(t.text), at };
  }
  /** Nothing in the composer after its cursor (as read before this frame): a Ctrl-U there leaves it empty. False when that can't be read. */
  private async nothingAfterCursor(): Promise<boolean> {
    const r = await this.composerRead();
    return r !== null && r.at !== null && r.text.slice(r.at).trim() === "";
  }
  private async composer(): Promise<string | null> {
    const r = await this.composerRead();
    return r === null ? null : r.text.trim();
  }

  /** rebuilt: the line is this composer as read with what this frame typed put where it lands, so it's the line that submits; the
   *  composer as it was before the frame isn't checked again over it. Shell mode is still read from the screen. */
  private async enter(line: string | null, rebuilt = false, fromInput = false): Promise<TalkDecision> {
    // fromInput: the line was rebuilt from text already in the input (not typed here), so cleanup doesn't own it.
    this.refused = line; this.refusedFromInput = fromInput;
    if (line !== null && line.startsWith("!")) return { ok: false, why: "bang" };
    const typed = line === null ? null : leaveCommand(line);
    if (typed) return { ok: false, why: "leave", key: typed };
    // What this viewer typed isn't the whole composer (history, another viewer, a line edited with the cursor): read it from the screen.
    // Shell mode as either harness draws it: Claude Code's "!" in its box, Codex's "!" prompt row and its "Shell mode" label (a "!" put at
    // the start of a line with Ctrl-A or Home switches Codex into it, and its composer reader can't read that row).
    const screen = await this.screen();
    if (screen && composerShellMode(screen)) { this.refused = (await this.composerRead())?.text.trim() ?? null; this.refusedFromInput = true; return { ok: false, why: "bang" }; }
    // A rebuilt line was checked above, and it's what submits ("/exit", Home, "Explain " submits "Explain /exit": CodeRabbit on #5770).
    if (rebuilt) return { ok: true };
    // The composer as Core's reader sees it, else its prompt row as the screen shows it (history, the slash menu open).
    const shown = (await this.composer()) ?? promptRowText(screen);
    // Typed here when it's this viewer's own line as shown; otherwise read from the input (history, another viewer) and never cleared.
    this.refused = shown; this.refusedFromInput = !(line !== null && shown !== null && shown.trim() === line.trim());
    // What the agent will run, whichever harness: Codex runs any submitted line starting with "!" and draws it plainly ("› !cmd"), and a
    // "!" can reach the line's start without starting what this viewer typed (history, Home then "!", another viewer's edits).
    if (shown !== null && shown.trimStart().startsWith("!")) return { ok: false, why: "bang" };
    const leaving = shown === null ? null : leaveCommand(shown);
    if (leaving) return { ok: false, why: "leave", key: leaving };
    // Claude Code's slash menu: Enter runs the highlighted row, not what was typed ("/exi" with /exit highlighted runs /exit).
    const picked = leaveCommand(menuPick(screen) ?? "");
    if (picked) return { ok: false, why: "leave", key: picked };
    return { ok: true };
  }

  /** A "!" where this viewer's line is unknown: it starts a line when the composer (else its prompt row) shows nothing typed. Neither
   *  readable: not known to start one, so the "!" goes, as typing does when its input can't be read (an unknown composer is never taken
   *  as known empty). */
  private async startsLine(line: string | null): Promise<boolean> {
    if (line === "") return true;
    if (line !== null) return false;
    // The composer reader first, else the prompt row on the screen (Codex's reader often can't say). Only a positively read empty one
    // starts the line.
    const shown = (await this.composer()) ?? promptRowText(await this.screen());
    return shown !== null && shown.trim() === "";
  }

  /**
   * After a refusal at Enter (decision.clear): remove the refused line from the agent's input, and only that line, and only one typed here.
   * A line read from the input (a reconnect, history, another viewer, shell mode) is never cleared: it's left as it is and said ("changed",
   * untyped). The input is read whole with Core's composer reader (a prompt row alone isn't the whole input) before the next key batch:
   * unreadable, nothing more is sent ("unread"); holding anything but what's left of the refused line (another viewer's new draft, text typed
   * outside Talk), it's left as it is ("changed"). Each round: End then Ctrl-U (Ctrl-U deletes only to the cursor's left), then Backspace
   * (it joins a draft's line before, or leaves an empty shell mode), at most four rounds. Cleared only when the reader reads it empty and the
   * screen shows no shell mode. "What's left" is exact: the refused line with whole lines taken from its end, never a prefix of it.
   * send: the keys to the pane, past Talk, with `stillOurs`, the check that the input still holds exactly what's being removed; its caller
   * runs that check in the key's own slot of the pane's input queue and returns false when it said no (nothing written). settleMs: the
   * pane's redraw after each send. A send that throws may still have reached the pane (a write whose answer was lost): the line it was
   * clearing is forgotten first (unknown, as after any unconfirmed cleanup), so the next line is read from the input, not taken to
   * continue the refused one.
   */
  async clear(keysOut: (keys: string[], stillOurs?: () => Promise<boolean>) => Promise<boolean | "interrupted" | void>, { settleMs = 120 }: { settleMs?: number } = {}): Promise<TalkClear> {
    const send = async (keys: string[], stillOurs?: () => Promise<boolean>) => {
      try { return await keysOut(keys, stillOurs); } catch (error) { this.line = null; throw error; }
    };
    const refused = this.refused?.trim() ?? null, typedHere = !this.refusedFromInput;
    this.refused = null; this.refusedFromInput = false; this.held = false;
    const settle = () => (settleMs > 0 ? new Promise<void>((r) => setTimeout(r, settleMs)) : Promise.resolve());
    const before = await this.composerRead();
    if (before === null) { this.line = null; return { cleared: false, left: "unread", text: refused }; }
    const now = before.text.trim();
    if (!typedHere && now !== "") { this.line = null; return { cleared: false, left: "changed", text: now, untyped: true }; }
    // What the input holds now: "empty" (the reader reads nothing and the screen shows no shell mode), "part" (what's left is still the
    // refused line, or the start of it: Ctrl-U took a draft's last line; or an empty shell mode), "unread", or "changed" with what it holds.
    const look = async (): Promise<{ is: "empty" | "part" | "unread" } | { is: "changed"; text: string }> => {
      const screen = await this.screen();
      const r = await this.composerRead();
      if (r === null || !screen) return { is: "unread" };
      const t = r.text.trim();
      if (t === "") return composerShellMode(screen) ? { is: "part" } : { is: "empty" };
      // Only what the keys sent so far can have left: the refused line with whole lines taken from its end (End then Ctrl-U takes the
      // last line; Backspace the break before it, and Claude Code's "\\" continuation with it). Any other text, a prefix included, isn't
      // Talk's.
      for (let i = stage0; i <= lines.length; i++) {
        const stage = stageText(i);
        if (t === stage || t === stage.replace(/\\$/, "")) { stage0 = i; return { is: "part" }; }
      }
      return { is: "changed", text: t };
    };
    // The refused line as cleanup removes it, whole line by whole line from its end: stage 0 is the whole line, stage lines.length is empty.
    // Each stage's text is made only when it's compared.
    const lines = refused === null ? [] : refused.split("\n");
    const stageText = (i: number): string => lines.slice(0, Math.max(0, lines.length - i)).join("\n").trim();
    let stage0 = 0;
    // Each key is sent only while the input still holds exactly what cleanup is removing: checked in the same slot of the pane's input
    // queue as the key (send's caller runs it there), so another viewer's edit that lands between this read and the key is seen, and the
    // key isn't sent. The check holds no one's typing: an edit queued meanwhile waits only for this one key, as any write waits.
    const stillOurs = async (): Promise<boolean> => {
      const r = await this.composerRead();
      if (r === null) return false;
      const t = r.text.trim();
      const stage = stageText(stage0);
      return t === stage || t === stage.replace(/\\$/, "");
    };
    let first = now === "" ? await look() : refused !== null && now === refused ? { is: "part" as const } : { is: "changed" as const, text: now };
    // The refused line may be written but not drawn yet: read again after a settle, and go on from what that shows. Still empty, it's said
    // as not confirmed, never as cleared (no key was sent).
    if (first.is === "empty" && refused) {
      await settle();
      first = await look();
      if (first.is === "empty") { this.line = null; return { cleared: false, left: "unread", text: refused }; }
    }
    if (first.is === "empty") { this.line = ""; return { cleared: true, text: "" }; }
    if (first.is === "unread") { this.line = null; return { cleared: false, left: "unread", text: refused }; }
    if (first.is === "changed" || !typedHere) { this.line = null; return { cleared: false, left: "changed", text: first.is === "changed" ? first.text : null, ...(typedHere ? {} : { untyped: true as const }) }; }
    for (let round = 0; round < 4; round++) {
      for (const keys of [["C-e", "C-u"], ["BSpace"]]) {
        const sent = await send(keys, stillOurs);
        // Another viewer wrote to the pane since the refusal: Talk's authority over the input ended there, drawn yet or not. Nothing sent.
        if (sent === "interrupted") { this.line = null; return { cleared: false, left: "interrupted", text: refused }; }
        // Not sent: the input no longer held what cleanup is removing at the key's turn. Read it to say what's there.
        if (sent === false) {
          const at = await look();
          this.line = null;
          if (at.is === "empty") return { cleared: true, text: refused ?? "" };
          return at.is === "changed" ? { cleared: false, left: "changed", text: at.text } : { cleared: false, left: "unread", text: refused };
        }
        await settle();
        // Read again before anything else is sent: a person may have typed meanwhile, and their words are never taken for Talk's line.
        const at = await look();
        if (at.is === "empty") { this.line = ""; return { cleared: true, text: refused ?? "" }; }
        if (at.is === "unread") { this.line = null; return { cleared: false, left: "unread", text: refused }; }
        if (at.is === "changed") { this.line = null; return { cleared: false, left: "changed", text: at.text }; }
      }
    }
    this.line = null;
    return { cleared: false, left: "unread", text: refused };
  }


  /** The next Ctrl-C would quit the agent: the screen says so, or one passed under a second ago at an idle prompt (an empty composer, no
   *  work running). Otherwise this Ctrl-C passes, and its time is kept. emptied: this same frame already cleared the composer (Ctrl-U),
   *  so it's empty whatever the screen read before the frame shows. */
  private async ctrlCQuits(emptied = false): Promise<string | null> {
    const screen = await this.screen();
    // Trimmed first: a fresh session (or one after /clear) draws its box high, with blank rows under it.
    const tail = screen ? screen.replace(/\s+$/, "").split("\n").slice(-8).join("\n") : "";
    if (tail && EXIT_ARMED.test(tail)) return SECOND_CTRL_C;
    const outAt = (() => { try { return this.probe.lastOutputAt?.() ?? null; } catch { return null; } })();
    const working = (!!tail && WORKING.test(tail)) || (outAt !== null && this.now() - outAt < WRITING_MS);
    // Codex (CLI 0.171): the FIRST Ctrl-C at an idle, empty composer quits it. Only when the composer reads empty (the reader, else its prompt
    // row): a draft is cleared by that Ctrl-C, and a composer that can't be read passes as before.
    if (this.codex && !working) {
      const shown = emptied ? "" : (await this.composer()) ?? promptRowText(screen);
      if (shown !== null && shown.trim() === "") return "Ctrl-C";
    }
    const soon = this.now() - this.ctrlCAt < SECOND_CTRL_C_MS;
    // Idle: nothing typed, or the composer can't be read (after a first Ctrl-C Claude Code's footer changes, and the reader says unknown).
    if (soon && !working && (emptied || ((await this.composer()) ?? "") === "")) return SECOND_CTRL_C;
    this.ctrlCAt = this.now();
    return null;
  }

  private async keys(keys: string[]): Promise<TalkDecision> {
    const tokens: Token[] = [];
    for (const raw of keys) {
      const k = keyName(raw);
      if (LEAVE_KEYS.has(k)) return { ok: false, why: "leave", key: LEAVE_KEYS.get(k) };
      if (k === "Space") { tokens.push({ c: " " }); continue; }
      if (KEY_NAME.test(k)) { tokens.push({ k }); continue; }
      if (k.replace(FOCUS_REPORT, "") === "") continue;   // a focus report, not typing
      // Not a key name: tmux types it as it is, so it's text.
      for (const [ch, key] of LEAVE_CHARS) if (k.includes(ch)) return { ok: false, why: "leave", key };
      for (const c of k) tokens.push({ c });
    }
    return this.run(tokens);
  }

  private async text(input: string): Promise<TalkDecision> {
    const raw = input.replace(FOCUS_REPORT, "");
    for (const [ch, key] of LEAVE_CHARS) if (raw.includes(ch)) return { ok: false, why: "leave", key };
    const tokens: Token[] = [];
    let at = 0;
    const typed = (part: string) => { for (const c of part.replace(PASTE_END, "")) tokens.push({ c }); };
    for (const m of raw.matchAll(PASTE)) { typed(raw.slice(at, m.index)); tokens.push({ paste: m[1]! }); at = m.index! + m[0].length; }
    typed(raw.slice(at));
    return this.run(tokens);
  }

  /** One frame, in order. Nothing of a refused frame is sent. */
  private async run(tokens: Token[]): Promise<TalkDecision> {
    let line = this.line, held = this.held;
    // Something this viewer typed in earlier frames may be in the agent's input (a line typed so far, or one Talk can't know): a refusal at
    // Enter then leaves it there (decision.clear). A refused frame sends nothing of itself, so a line typed and refused in one frame leaves none.
    const residue = this.line !== "";
    // The composer read describes the screen before this frame: once this frame has made its line unknown, a "!" after that can't be
    // checked against it, so it's refused.
    let unknownHere = false;
    // What this frame typed after an unknown line (from before the frame): appended at the composer's end, so a "!" after it is mid-line,
    // and Enter checks the composer as read before the frame with it added. Deleting past it makes the line unknown here too (CodeRabbit on
    // #5770: after history, Backspace then "!" then Enter was checked against the composer before the Backspace).
    let tail = "";
    const unknown = () => { line = null; unknownHere = true; tail = ""; };
    // A Ctrl-C that passed earlier in this frame changes the composer (it clears a draft) before the next one is checked against the screen
    // read before the frame, so a second one here is held back (CodeRabbit on #5770: a Codex draft, then C-c C-c, quit it).
    let ctrlCHere = false;
    // A clear earlier in this frame (Ctrl-U) empties the composer after the screen was read, so a Ctrl-C after it is judged on an empty
    // composer (CodeRabbit on #5770: C-u then C-c quit an idle Codex). The clear is proof only while the line is still known empty at the
    // Ctrl-C: typing after it, a move or history (the line is unknown) or an Enter ends it, and an unknown line is never taken as empty.
    // Ctrl-U deletes from the cursor back to the line's start, so it empties the composer only when nothing is after the cursor: known from
    // the composer as read, with this frame's typing before the cursor (typing never moves what's after it). Where the cursor isn't known,
    // or this frame moved it, the composer isn't known empty, and the Ctrl-C after it is judged as it was (CodeRabbit on #5770: cursor 0).
    let clearedHere = false;
    const emptiedNow = () => clearedHere && line === "";
    const startsLine = async () => (line === null && unknownHere) || (line === null && tail !== "" ? false : this.startsLine(line));
    // A refused "!" holds the rest of its line, unless this same frame ends it.
    const bang = (i: number): TalkDecision => { this.held = !tokens.slice(i + 1).some(isEnter); return { ok: false, why: "bang" }; };
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i]!;
      if ("paste" in t) {
        if (held) return { ok: false, why: "bang", quiet: true };
        if (t.paste.startsWith("!") && await startsLine()) return bang(i);
        if (/[\r\n]/.test(t.paste) || line === null) unknown(); else line += t.paste;
        continue;
      }
      const k = "k" in t ? t.k : null;
      const ch = "c" in t ? t.c : null;
      if (k === "C-c" || ch === "\x03") {
        if (ctrlCHere) return { ok: false, why: "leave", key: SECOND_CTRL_C };
        const quits = await this.ctrlCQuits(emptiedNow()); if (quits) return { ok: false, why: "leave", key: quits };
        ctrlCHere = true;
      }
      if ((k !== null && CLEAR_KEYS.has(k)) || (ch !== null && CLEAR_CHARS.has(ch))) {
        // A Ctrl-C that passed clears the whole draft; a Ctrl-U only what's before the cursor.
        const ctrlU = k === "C-u" || ch === "\x15";
        clearedHere = ctrlU ? !unknownHere && await this.nothingAfterCursor() : true;
        line = ""; held = false; continue;
      }
      // Esc: the Escape key, or a lone ESC as text. An escape sequence (an arrow, Home) moves through the line.
      if (k === "Escape" || (ch === "\x1b" && i === tokens.length - 1)) { held = false; unknown(); continue; }
      if (held) {
        // Backspace releases it: the "!" never reached the composer, so there's nothing to delete, and the next character starts the line.
        if (k === "BSpace" || ch === "\x7f" || ch === "\b") { held = false; line = ""; continue; }
        // Enter ends the held line and is swallowed (the agent's composer is empty: the "!" never reached it).
        if (isEnter(t)) { this.line = ""; this.held = false; }
        return { ok: false, why: "bang", quiet: true };
      }
      if (isEnter(t)) {
        // The same frame made the line unknown (history, Home, Ctrl-A...): the screen Enter would read is from before this frame, so the
        // line it submits can't be checked. One key per frame (as Studio sends them) reads the screen after the move instead.
        if (line === null && unknownHere) { this.refused = null; this.refusedFromInput = false; return { ok: false, why: "unchecked", ...(residue ? { clear: true as const } : {}) }; }
        let submits = line, rebuilt = false, fromInput = false;
        if (line === null && tail !== "") {
          // The composer before this frame, with what this frame typed put where it lands: at the cursor when the reader says where that is
          // ("ls", Home, "!" submits "!ls"; CodeRabbit on #5770), else at its end, as before. Unreadable, it's never taken as known empty:
          // Enter checks what the screen shows (enter(null)), so ordinary words still go (fail open). Built from the untrimmed text ("/ " then
          // "exit" is "/ exit"), and only its start is trimmed to judge it, as the composer read was.
          const read = await this.composerRead();
          const base = read?.text ?? promptRowText(await this.screen());
          const at = read?.at ?? base?.length ?? 0;
          submits = base === null ? null : (base.slice(0, at) + tail + base.slice(at)).trimStart();
          rebuilt = base !== null;
          // What the input already held is in the line: it wasn't typed here (a draft typed in Full terminal, history), so it's never cleared.
          fromInput = base !== null && base.trim() !== "";
        }
        const d = await this.enter(submits, rebuilt, fromInput);
        tail = ""; clearedHere = false;
        // Earlier frames' typing, or a line read from the agent's input itself (a reconnect, history, another viewer): it's in the input.
        if (!d.ok) return residue || this.refusedFromInput ? { ...d, clear: true } : d;
        // Claude Code's line continuation: a "\" before Enter adds a line to the same message instead of sending it.
        line = line !== null && line.endsWith("\\") ? `${line.slice(0, -1)}\n` : "";
        continue;
      }
      // A line already unknown before this frame changes here too: the screen read is from before it, so it's unknown here as well
      // (CodeRabbit on #5770: after history, Backspace then "!" then Enter was checked against the old composer).
      if (k === "BSpace" || ch === "\x7f" || ch === "\b") {
        if (line !== null) line = line.slice(0, -1); else if (tail !== "") tail = tail.slice(0, -1); else unknown();
        continue;
      }
      if (k === "Tab" || k === "C-l" || ch === "\t") continue;
      if (k !== null) { unknown(); continue; }   // Up, Down, Home, Ctrl-W and the rest: the line isn't what this viewer typed any more
      if (ch! < " " || ch === "\x1b") { unknown(); continue; }   // the same as text (Ctrl-W, Ctrl-A, an escape sequence)
      if (ch === "!" && await startsLine()) return bang(i);
      if (line === null) tail += ch; else line += ch;
    }
    this.line = line; this.held = held;
    return { ok: true };
  }
}

export const isTerminalMode = (v: unknown): v is TerminalMode => v === "talk" || v === "full";
