import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { TalkGate, TALK_WORDS, type TalkProbe } from "../src/terminal/talk-gate.js";
import { composerShellMode } from "../src/domain/composer-prompts.js";
import { readTerminalMode, writeTerminalMode } from "../src/domain/terminal/terminal-mode.js";

// Claude Code's composer as tmux captures it (Claude Code 2.1.356): the input line between two rules, a footer under them.
const RULE = "─".repeat(60);
const composer = (input: string, footer = "  ⏵⏵ auto mode on (shift+tab to cycle)") => ["  ● Done.", "", RULE, input, RULE, footer].join("\n");
const probe = (o: { fg?: string | null; screen?: string | null } = {}): TalkProbe => ({
  foreground: async () => (o.fg === undefined ? "claude" : o.fg),
  screen: async () => (o.screen === undefined ? composer("❯ ") : o.screen),
});

describe("composerShellMode", () => {
  it("reads Claude Code's shell mode from the screen: the ! glyph on the input line, or its footer", () => {
    expect(composerShellMode(composer("❯ Try \"edit <filepath> to…\""))).toBe(false);
    expect(composerShellMode(composer("! echo hi"))).toBe(true);
    expect(composerShellMode(composer("❯ ", "  ! for shell mode"))).toBe(true);
    expect(composerShellMode(composer("❯  !echo spaced"))).toBe(false);   // a leading space keeps the prompt: text to the model
    // Agent output above the composer that starts with "!" isn't the input.
    expect(composerShellMode(["! not the input", RULE, "❯ hello", RULE, "  ? for shortcuts"].join("\n"))).toBe(false);
  });
});

describe("TalkGate", () => {
  it("passes ordinary typing, Enter, Ctrl-C and Esc", async () => {
    const g = new TalkGate(probe());
    for (const ch of "What changed?") expect(await g.admit({ type: "text", text: ch })).toEqual({ ok: true });
    expect(await g.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: true });
    expect(await g.admit({ type: "keys", keys: ["C-c"] })).toEqual({ ok: true });
    expect(await g.admit({ type: "keys", keys: ["Escape"] })).toEqual({ ok: true });
    expect(await g.admit({ type: "text", text: "Wow! it works" })).toEqual({ ok: true });   // a ! inside a line is just a character
  });

  it("refuses a ! that would start a line, typed or pasted, so shell mode never opens", async () => {
    const g = new TalkGate(probe());
    expect(await g.admit({ type: "text", text: "!" })).toEqual({ ok: false, why: "bang" });
    expect(await g.admit({ type: "text", text: "!rm -rf ~\r" })).toEqual({ ok: false, why: "bang" });
    // After an Enter the next line starts again.
    await g.admit({ type: "text", text: "hello" }); await g.admit({ type: "keys", keys: ["Enter"] });
    expect(await g.admit({ type: "text", text: "!" })).toEqual({ ok: false, why: "bang" });
    // A paste whose later line starts with ! is refused whole.
    expect(await new TalkGate(probe()).admit({ type: "text", text: "fine line\n!touch /tmp/x\n" })).toEqual({ ok: false, why: "bang" });
    // A leading space is text to the model (Claude Code keeps its prompt).
    expect(await new TalkGate(probe()).admit({ type: "text", text: " !not a command" })).toEqual({ ok: true });
  });

  it("refuses Enter while the screen shows shell mode (a ! line brought back from history)", async () => {
    let screen = composer("❯ ");
    const g = new TalkGate({ foreground: async () => "claude", screen: async () => screen });
    expect(await g.admit({ type: "keys", keys: ["Up"] })).toEqual({ ok: true });
    screen = composer("! touch /tmp/x");
    expect(await g.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: false, why: "bang" });
  });

  it("refuses keys that leave or suspend the agent", async () => {
    const g = new TalkGate(probe());
    for (const k of ["C-d", "C-z", "C-\\"]) expect(await g.admit({ type: "keys", keys: [k] })).toEqual({ ok: false, why: "leave" });
    expect(await g.admit({ type: "text", text: "\x04" })).toEqual({ ok: false, why: "leave" });
    await g.admit({ type: "text", text: "/exit" });
    expect(await g.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: false, why: "leave" });
    expect(await new TalkGate(probe()).admit({ type: "text", text: "/quit\r" })).toEqual({ ok: false, why: "leave" });
    expect(await new TalkGate(probe()).admit({ type: "text", text: "/exits are documented\r" })).toEqual({ ok: true });
  });

  it("a pane whose foreground is a shell (a plain terminal, or an agent that quit) is view-only", async () => {
    for (const fg of ["zsh", "-zsh", "bash", "sh", "fish"]) {
      expect(await new TalkGate(probe({ fg })).admit({ type: "text", text: "ls" })).toEqual({ ok: false, why: "plain" });
    }
    expect(await new TalkGate(probe({ fg: "codex" })).admit({ type: "text", text: "ls" })).toEqual({ ok: true });
    expect(await new TalkGate(probe({ fg: null })).admit({ type: "text", text: "ls" })).toEqual({ ok: true });   // unreadable: fails open
  });

  it("says why in one line each", () => {
    expect(TALK_WORDS.plain).toBe("[OpenRig: A plain terminal is view-only in Talk. Full terminal lets you type.]");
    expect(TALK_WORDS.bang).toMatch(/starting with ! runs a shell command/);
  });
});

describe("terminal mode", () => {
  it("is Talk until someone changes it, and records who and when", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "tmode-"));
    try {
      expect(readTerminalMode(home)).toEqual({ mode: "talk", by: null, at: null });
      const rec = writeTerminalMode("full", "maya@external", home, () => new Date("2026-12-25T08:00:00Z"));
      expect(rec).toEqual({ mode: "full", by: "maya@external", at: "2026-12-25T08:00:00.000Z" });
      expect(readTerminalMode(home)).toEqual(rec);
      fs.writeFileSync(path.join(home, "terminal-mode.json"), "{not json");
      expect(readTerminalMode(home).mode).toBe("talk");
      expect(() => writeTerminalMode("open" as never, null, home)).toThrow();
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
});
