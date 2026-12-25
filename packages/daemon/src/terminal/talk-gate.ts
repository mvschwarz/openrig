import { composerShellMode } from "../domain/composer-prompts.js";
import type { TerminalInputMessage } from "./TerminalSessionBroker.js";

// Talk: the agent terminal's default. A person types to the agent and it answers. What a terminal can do beyond that is the owner's
// switch (Full terminal), because neither harness can lock it: a line starting with "!" runs as the person's own shell command in Claude
// Code and in Codex (no approval, no sandbox on a Mac, no hook sees it), and leaving the agent leaves the shell it was started in.
// So in Talk, before a key reaches the pane:
//   - a "!" that would start a line is refused, so shell mode never opens; and Enter is refused while the screen shows shell mode (a
//     "!" line brought back from history);
//   - keys that leave or suspend the agent (Ctrl-D, Ctrl-Z, Ctrl-\, a "/exit" or "/quit" line) are refused; Ctrl-C and Esc pass, they
//     stop the agent's work;
//   - when the pane's foreground program is a shell (a plain terminal, or an agent that has quit), nothing is typed: view-only.
// Each refusal is one line to this viewer, never silent. Full terminal passes everything, as before.

export type TerminalMode = "talk" | "full";

/** A pane's foreground program that is a shell, not an agent (tmux's pane_current_command; a login shell reads "-zsh"). */
const SHELL = /^-?(sh|bash|zsh|fish|dash|ksh|mksh|tcsh|csh|ash|nu|pwsh|login)$/;

// The words a person sees. <machine> is this machine's name as a person knows it (thisMachineName), else "this machine".
export const TALK_WORDS = Object.freeze({
  bang: (machine: string) => `Talk doesn't send lines that start with ! (they'd run on ${machine} directly). Switch to Full terminal to run it.`,
  leave: (key: string) => `Talk doesn't send ${key}, which would leave a command line behind. Switch to Full terminal if you mean it.`,
  quit: "The agent has quit, so this is now a plain command line. Talk keeps it view-only. Switch to Full terminal to type.",
  plain: "A plain terminal is view-only in Talk. Full terminal lets you type.",
});
/** The line a refusal shows in the viewer's terminal. */
export const talkLine = (d: { why: TalkWhy; key?: string }, machine: string): string =>
  d.why === "bang" ? TALK_WORDS.bang(machine) : d.why === "leave" ? TALK_WORDS.leave(d.key ?? "that key") : TALK_WORDS[d.why];

export interface TalkProbe {
  /** The pane's foreground program, or null when it can't be read. */
  foreground(): Promise<string | null>;
  /** The pane's visible screen, or null when it can't be read. */
  screen(): Promise<string | null>;
  /** The agent's composer input as Core's composer reader sees it (session-transport inspectComposerInput: the input box at the cursor,
   *  a dim suggestion left out): "" when it's empty, its text, or null when it can't be read. Optional: without it, "unknown". */
  composer?(): Promise<string | null>;
}

export type TalkWhy = "bang" | "leave" | "quit" | "plain";
/** quiet: the rest of a line already refused (its line is still showing), so the viewer isn't told again in the terminal itself. */
export type TalkDecision = { ok: true } | { ok: false; why: TalkWhy; key?: string; quiet?: boolean };

const ENTER = new Set(["Enter", "C-m", "KPEnter"]);
const LEAVE_KEYS = new Map([["C-d", "Ctrl-D"], ["C-z", "Ctrl-Z"], ["C-\\", "Ctrl-\\"]]);
const LEAVE_CHARS = new Map([["\x04", "Ctrl-D"], ["\x1a", "Ctrl-Z"], ["\x1c", "Ctrl-\\"]]);
const LEAVE_LINES = new Set(["/exit", "/quit"]);
/** Keys (and the same as text) that empty the composer's line: Ctrl-C, Ctrl-U, Esc. They pass, and end a held line. */
const CLEAR_KEYS = new Set(["C-c", "C-u", "Escape"]);
const CLEAR_CHARS = new Set(["\x03", "\x15"]);
/** xterm wraps a paste in these (bracketed paste), so the paste's own first character is what starts the line. */
const PASTE_MARKS = /\x1b\[20[01]~/g;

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
  /** This socket saw an agent in front of the pane: a shell there later means the agent quit (else it's a plain terminal). */
  private sawAgent = false;

  constructor(private readonly probe: TalkProbe) {}

  /** What's in front of the pane now: "shell" (view-only in Talk; why says quit or plain), "agent", or null when unreadable. */
  async front(): Promise<{ shell: true; why: "quit" | "plain" } | { shell: false } | null> {
    const fg = await this.probe.foreground().catch(() => null);
    if (!fg) return null;
    if (SHELL.test(fg.trim())) return { shell: true, why: this.sawAgent ? "quit" : "plain" };
    this.sawAgent = true;
    return { shell: false };
  }

  async admit(msg: TerminalInputMessage): Promise<TalkDecision> {
    // Fail open on an unreadable pane: the screen check at Enter still refuses a shell-mode line.
    const f = await this.front();
    if (f?.shell) return { ok: false, why: f.why };
    return msg.type === "keys" ? this.keys(msg.keys) : this.text(msg.text);
  }

  private async screen(): Promise<string | null> { return this.probe.screen().catch(() => null); }
  private async composer(): Promise<string | null> {
    const t = await (this.probe.composer?.() ?? Promise.resolve(null)).catch(() => null);
    return t === null ? null : t.trim();
  }

  private async enter(line: string | null): Promise<TalkDecision> {
    if (line !== null && line.startsWith("!")) return { ok: false, why: "bang" };
    if (line !== null && LEAVE_LINES.has(line.trim())) return { ok: false, why: "leave", key: line.trim() };
    // What this viewer typed isn't the whole composer (history, another viewer, a line edited with the cursor): read it from the screen.
    const screen = await this.screen();
    if (screen && composerShellMode(screen)) return { ok: false, why: "bang" };
    const shown = await this.composer();
    if (shown !== null && LEAVE_LINES.has(shown)) return { ok: false, why: "leave", key: shown };
    return { ok: true };
  }

  /** A "!" where this viewer's line is unknown: it starts a line when the composer shows nothing typed. Unreadable: let it pass (Enter
   *  is still checked against the screen). */
  private async startsLine(line: string | null): Promise<boolean> {
    if (line === "") return true;
    if (line !== null) return false;
    return (await this.composer()) === "";
  }

  private async keys(keys: string[]): Promise<TalkDecision> {
    let line = this.line, held = this.held;
    for (const k of keys) {
      if (LEAVE_KEYS.has(k)) return { ok: false, why: "leave", key: LEAVE_KEYS.get(k) };
      if (CLEAR_KEYS.has(k)) { line = ""; held = false; continue; }
      if (held) {
        // Enter ends the held line and is swallowed (the agent's composer is empty: the "!" never reached it).
        if (ENTER.has(k)) { this.line = ""; this.held = false; }
        return { ok: false, why: "bang", quiet: true };
      }
      if (ENTER.has(k)) { const d = await this.enter(line); if (!d.ok) return d; line = ""; continue; }
      if (k === "BSpace") { line = line === null ? null : line.slice(0, -1); continue; }
      if (k === "Tab" || k === "C-l") continue;
      line = null;   // Up, Down, Home and the rest: the composer's line isn't what this viewer typed any more
    }
    this.line = line; this.held = held;
    return { ok: true };
  }

  private async text(raw: string): Promise<TalkDecision> {
    for (const [ch, key] of LEAVE_CHARS) if (raw.includes(ch)) return { ok: false, why: "leave", key };
    const text = raw.replace(PASTE_MARKS, "");
    let line = this.line, held = this.held;
    // A paste is judged as a whole: any of its lines starting with "!" refuses all of it.
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      if (CLEAR_CHARS.has(ch)) { line = ""; held = false; continue; }
      if (ch === "\x1b") {
        // A lone Esc clears like the Esc key; an escape sequence (an arrow, Home) moves through the line, so the line is unknown.
        if (i === text.length - 1) { line = ""; held = false; continue; }
        if (held) return { ok: false, why: "bang", quiet: true };
        line = null; continue;
      }
      if (held) {
        if (ch === "\r" || ch === "\n") { this.line = ""; this.held = false; }
        return { ok: false, why: "bang", quiet: true };
      }
      if (ch === "\r" || ch === "\n") { const d = await this.enter(line); if (!d.ok) return d; line = ""; continue; }
      if (ch === "\x7f" || ch === "\b") { line = line === null ? null : line.slice(0, -1); continue; }
      if (ch === "!" && (await this.startsLine(line))) {
        // Nothing of this frame is sent. If the "!" line isn't ended in this same frame, the rest of it, typed next, is held back too.
        this.held = !/[\r\n]/.test(text.slice(i + 1));
        return { ok: false, why: "bang" };
      }
      line = line === null ? null : line + ch;
    }
    this.line = line; this.held = held;
    return { ok: true };
  }
}

export const isTerminalMode = (v: unknown): v is TerminalMode => v === "talk" || v === "full";
