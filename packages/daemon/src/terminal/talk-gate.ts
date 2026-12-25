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

export const TALK_WORDS = Object.freeze({
  bang: "[OpenRig: Talk mode. A line starting with ! runs a shell command, so it wasn't sent. Full terminal lets you run it.]",
  leave: "[OpenRig: Talk mode. That would leave the agent, so it wasn't sent. Full terminal allows it.]",
  plain: "[OpenRig: A plain terminal is view-only in Talk. Full terminal lets you type.]",
});

export interface TalkProbe {
  /** The pane's foreground program, or null when it can't be read. */
  foreground(): Promise<string | null>;
  /** The pane's visible screen, or null when it can't be read. */
  screen(): Promise<string | null>;
}

export type TalkDecision = { ok: true } | { ok: false; why: keyof typeof TALK_WORDS };

const ENTER = new Set(["Enter", "C-m", "KPEnter"]);
const LEAVE_KEYS = new Set(["C-d", "C-z", "C-\\"]);
const LEAVE_CHARS = /[\x04\x1a\x1c]/;
const LEAVE_LINES = new Set(["/exit", "/quit"]);

/**
 * One viewer's Talk gate. It keeps the line typed since the last Enter (what this viewer typed, not the agent's whole composer), so a
 * "!" can be refused as it would start a line, and a "/exit" line at its Enter. Keys that move through history make that line unknown;
 * the screen check at Enter covers it.
 */
export class TalkGate {
  /** The line typed since the last Enter; null when it can't be known (history, cursor moves). */
  private line: string | null = "";

  constructor(private readonly probe: TalkProbe) {}

  async admit(msg: TerminalInputMessage): Promise<TalkDecision> {
    // Fail open on an unreadable pane: the roster filter in front still keeps keys out of a quit agent's shell.
    const fg = await this.probe.foreground().catch(() => null);
    if (fg && SHELL.test(fg.trim())) return { ok: false, why: "plain" };
    const next = msg.type === "keys" ? this.keys(msg.keys) : this.text(msg.text);
    const verdict = await next;
    return verdict;
  }

  private async enter(line: string | null): Promise<TalkDecision> {
    if (line !== null && line.startsWith("!")) return { ok: false, why: "bang" };
    if (line !== null && LEAVE_LINES.has(line.trim())) return { ok: false, why: "leave" };
    const screen = await this.probe.screen().catch(() => null);
    if (screen && composerShellMode(screen)) return { ok: false, why: "bang" };
    return { ok: true };
  }

  private async keys(keys: string[]): Promise<TalkDecision> {
    let line = this.line;
    for (const k of keys) {
      if (LEAVE_KEYS.has(k)) return { ok: false, why: "leave" };
      if (ENTER.has(k)) { const d = await this.enter(line); if (!d.ok) return d; line = ""; continue; }
      if (k === "C-c" || k === "C-u") { line = ""; continue; }
      if (k === "BSpace") { line = line === null ? null : line.slice(0, -1); continue; }
      if (k === "Tab" || k === "Escape" || k === "C-l") continue;
      line = null;   // Up, Down, Home and the rest: the composer's line isn't what this viewer typed any more
    }
    this.line = line;
    return { ok: true };
  }

  private async text(text: string): Promise<TalkDecision> {
    if (LEAVE_CHARS.test(text)) return { ok: false, why: "leave" };
    let line = this.line;
    // A paste is judged as a whole: any of its lines starting with "!" refuses all of it.
    for (const ch of text) {
      if (ch === "\r" || ch === "\n") { const d = await this.enter(line); if (!d.ok) return d; line = ""; continue; }
      if (ch === "!" && line === "") return { ok: false, why: "bang" };
      line = line === null ? null : line + ch;
    }
    this.line = line;
    return { ok: true };
  }
}

export const isTerminalMode = (v: unknown): v is TerminalMode => v === "talk" || v === "full";
