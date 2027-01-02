import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { OutputClock, TalkGate, TALK_WORDS, brokerCleanupSend, clearLine, talkLine, type TalkProbe } from "../src/terminal/talk-gate.js";
import { TerminalSessionBroker } from "../src/terminal/TerminalSessionBroker.js";
import { composerShellMode } from "../src/domain/composer-prompts.js";
import { inspectComposerInput } from "../src/domain/session-transport.js";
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
    expect(await new TalkGate(probe()).admit({ type: "text", text: "!rm -rf ~\r" })).toEqual({ ok: false, why: "bang" });
    // After an Enter the next line starts again (this Enter ends the held "!" line unsent).
    await g.admit({ type: "keys", keys: ["Enter"] });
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
    expect(await g.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: false, why: "bang", clear: true });
  });

  it("refuses keys that leave or suspend the agent", async () => {
    const g = new TalkGate(probe());
    for (const [k, key] of [["C-d", "Ctrl-D"], ["C-z", "Ctrl-Z"], ["C-\\", "Ctrl-\\"]]) expect(await g.admit({ type: "keys", keys: [k] })).toEqual({ ok: false, why: "leave", key });
    expect(await g.admit({ type: "text", text: "\x04" })).toEqual({ ok: false, why: "leave", key: "Ctrl-D" });
    await g.admit({ type: "text", text: "/exit" });
    expect(await g.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: false, why: "leave", key: "/exit", clear: true });
    expect(await new TalkGate(probe()).admit({ type: "text", text: "/quit\r" })).toEqual({ ok: false, why: "leave", key: "/quit" });
    expect(await new TalkGate(probe()).admit({ type: "text", text: "/exits are documented\r" })).toEqual({ ok: true });
  });

  it("a pane whose foreground is a shell (a plain terminal, or an agent that quit) is view-only", async () => {
    for (const fg of ["zsh", "-zsh", "bash", "sh", "fish"]) {
      expect(await new TalkGate(probe({ fg })).admit({ type: "text", text: "ls" })).toEqual({ ok: false, why: "plain" });
    }
    expect(await new TalkGate(probe({ fg: "codex" })).admit({ type: "text", text: "ls" })).toEqual({ ok: true });
    expect(await new TalkGate(probe({ fg: null })).admit({ type: "text", text: "ls" })).toEqual({ ok: false, why: "unread" });   // never read: held back
  });

  it("an agent that quits leaves a plain command line: said as that, not as a plain terminal", async () => {
    let fg = "claude";
    const g = new TalkGate({ foreground: async () => fg, screen: async () => composer("❯ ") });
    expect(await g.admit({ type: "text", text: "hi" })).toEqual({ ok: true });
    fg = "zsh";
    expect(await g.admit({ type: "text", text: "ls" })).toEqual({ ok: false, why: "quit" });
  });

  // Found walking the first gate with a real Claude Code: five ways round it.
  it("a refused ! holds the rest of its line, typed key by key, so the agent never gets it as a request; Enter ends it unsent", async () => {
    const g = new TalkGate(probe());
    expect(await g.admit({ type: "text", text: "!" })).toEqual({ ok: false, why: "bang" });
    for (const ch of "touch /tmp/x") expect(await g.admit({ type: "text", text: ch })).toEqual({ ok: false, why: "bang", quiet: true });
    expect(await g.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: false, why: "bang", quiet: true });
    // The next line is free again.
    expect(await g.admit({ type: "text", text: "hello\r" })).toEqual({ ok: true });
    // Ctrl-U, Ctrl-C or Esc end a held line too, as keys or as text, and pass.
    for (const end of [{ type: "keys", keys: ["C-u"] }, { type: "text", text: "\x15" }, { type: "text", text: "\x03" }, { type: "keys", keys: ["Escape"] }, { type: "text", text: "\x1b" }] as const) {
      const h = new TalkGate(probe());
      await h.admit({ type: "text", text: "!" });
      expect(await h.admit(end)).toEqual({ ok: true });
      expect(await h.admit({ type: "text", text: "ls" })).toEqual({ ok: true });
    }
    // A pasted ! line with its own Enter is refused whole, and the line after it is free.
    const p = new TalkGate(probe());
    expect(await p.admit({ type: "text", text: "!touch /tmp/x\r" })).toEqual({ ok: false, why: "bang" });
    expect(await p.admit({ type: "text", text: "hi" })).toEqual({ ok: true });
  });

  it("reads a bracketed paste by what's inside it: a pasted ! line is refused", async () => {
    const g = new TalkGate(probe());
    expect(await g.admit({ type: "text", text: "\x1b[200~!touch /tmp/x\x1b[201~" })).toEqual({ ok: false, why: "bang" });
    expect(await g.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: false, why: "bang", quiet: true });
    expect(await new TalkGate(probe()).admit({ type: "text", text: "\x1b[200~fix the tests\x1b[201~" })).toEqual({ ok: true });
  });

  it("Ctrl-U as text clears the line, and Enter reads the composer itself: Up, Ctrl-U, /exit is still refused", async () => {
    let shown: string | null = "";
    const g = new TalkGate({ ...probe(), composer: async () => shown });
    expect(await g.admit({ type: "keys", keys: ["Up"] })).toEqual({ ok: true });
    expect(await g.admit({ type: "text", text: "\x15" })).toEqual({ ok: true });
    expect(await g.admit({ type: "text", text: "/exit\r" })).toEqual({ ok: false, why: "leave", key: "/exit" });
    // The line this viewer typed is unknown (an arrow as text), but the composer shows /quit: refused at Enter.
    const h = new TalkGate({ ...probe(), composer: async () => shown });
    await h.admit({ type: "text", text: "\x1b[A" });
    shown = "/quit";
    expect(await h.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: false, why: "leave", key: "/quit", clear: true });
    shown = "say /quit later";
    expect(await h.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: true });
  });

  // Claude Code's slash menu completes "/exi" to /exit at Enter, and while it's open Core's composer reader can't
  // read the box (state unknown), so a /exit brought back from history passed too.
  it("refuses only a bare /exit or /quit; a message that starts with one, or a prefix, goes; reads the prompt row itself while the menu is open", async () => {
    for (const typed of ["/exit", "/quit", "/EXIT", "  /quit  "]) {
      expect(await new TalkGate(probe()).admit({ type: "text", text: `${typed}\r` })).toMatchObject({ ok: false, why: "leave" });
    }
    for (const fine of ["/exi", "/e", "/q", "/exit now", "/exit is broken, look at the log", "/e see above", "/q about the build", "/export", "/", "/help", "/exits are documented", "hello /exit"]) {
      expect(await new TalkGate(probe()).admit({ type: "text", text: `${fine}\r` })).toEqual({ ok: true });
    }
    // History: the viewer's line is unknown, the composer reader says unknown (null), and the screen shows /exit with the menu open.
    const menu = ["  ● Done.", "", RULE, "❯ /exit", RULE, "  /exit            Exit the REPL", "  /export          Export the conversation"].join("\n");
    const g = new TalkGate({ foreground: async () => "claude", screen: async () => menu, composer: async () => null });
    await g.admit({ type: "keys", keys: ["Up"] });
    expect(await g.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: false, why: "leave", key: "/exit", clear: true });
    // As Claude Code draws it: the typed row and the menu's highlighted row both start with "❯"; what Enter runs is the highlighted one.
    const live = ["", RULE, "❯ /exi", RULE, "  ❯ /exit                            Exit the CLI"].join("\n");
    const h = new TalkGate({ foreground: async () => "claude", screen: async () => live, composer: async () => null });
    await h.admit({ type: "keys", keys: ["Up"] });
    expect(await h.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: false, why: "leave", key: "/exit", clear: true });
    const exp = new TalkGate({ foreground: async () => "claude", screen: async () => live.replace("❯ /exi", "❯ /exp").replace("❯ /exit                            Exit the CLI", "❯ /export                          Export the conversation"), composer: async () => null });
    await exp.admit({ type: "keys", keys: ["Up"] });
    expect(await exp.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: true });
    // R2-F2: an indented "❯ /exit" in the agent's output above the box (an answer quoting the menu) isn't a live menu: an ordinary
    // draft's Enter passes, and nothing is refused or cleared. The menu counts only under the current composer.
    let draft = "";
    const quoted = () => ["  ● The menu looks like this:", "  ❯ /exit                            Exit the CLI", "", RULE, `❯ ${draft}`, RULE, "  ⏵⏵ auto mode on (shift+tab to cycle)"].join("\n");
    const q = new TalkGate({ foreground: async () => "claude", screen: async () => quoted(), composer: async () => ({ text: draft, at: draft.length }) });
    for (const ch of "please explain that example") { expect(await q.admit({ type: "text", text: ch })).toEqual({ ok: true }); draft += ch; }
    expect(await q.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: true });
    // R3-F2: a quoted menu row inside a several-line draft is the draft's own words, between the box's rules: no menu is open, and Enter goes.
    const insideBox = ["  ● Done.", "", RULE, "❯ Please explain this example:", "  ❯ /exit    Exit the CLI", RULE, "  ⏵⏵ auto mode on (shift+tab to cycle)"].join("\n");
    const inside = new TalkGate({ foreground: async () => "claude", screen: async () => insideBox,
      composer: async () => ({ text: "Please explain this example:\n❯ /exit    Exit the CLI", at: 50 }) });
    await inside.admit({ type: "keys", keys: ["Up"] });
    expect(await inside.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: true });
    // A copied rule inside that draft is indented like its continuation rows; the box's closing rule is aligned with its prompt.
    // The indented one isn't the box's border, so the quoted row under it is still the draft's words, and Enter goes.
    const separated = ["  ● Done.", "", RULE, "❯ Please explain this example:", `  ${"─".repeat(24)}`, "  ❯ /exit    Exit the CLI", RULE, "  ⏵⏵ auto mode on (shift+tab to cycle)"].join("\n");
    const sep = new TalkGate({ foreground: async () => "claude", screen: async () => separated,
      composer: async () => ({ text: `Please explain this example:\n${"─".repeat(24)}\n❯ /exit    Exit the CLI`, at: 80 }) });
    await sep.admit({ type: "keys", keys: ["Up"] });
    expect(await sep.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: true });
    // With the menu open on an ordinary line, Enter passes.
    const ok = new TalkGate({ foreground: async () => "claude", screen: async () => menu.replace("❯ /exit", "❯ /help"), composer: async () => null });
    await ok.admit({ type: "keys", keys: ["Up"] });
    expect(await ok.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: true });
  });

  it("a second Ctrl-C that would quit the agent is held back; Ctrl-C that stops work passes", async () => {
    let footer = "  ⏵⏵ auto mode on (shift+tab to cycle)";
    const g = new TalkGate({ foreground: async () => "claude", screen: async () => composer("❯ ", footer) });
    expect(await g.admit({ type: "keys", keys: ["C-c"] })).toEqual({ ok: true });
    footer = "  Press Ctrl-C again to exit";
    expect(await g.admit({ type: "keys", keys: ["C-c"] })).toEqual({ ok: false, why: "leave", key: "a second Ctrl-C" });
    expect(await g.admit({ type: "text", text: "\x03" })).toEqual({ ok: false, why: "leave", key: "a second Ctrl-C" });
    footer = "  ctrl+c again to exit";   // a lowercase Claude Code
    expect(await g.admit({ type: "keys", keys: ["C-c"] })).toMatchObject({ ok: false, key: "a second Ctrl-C" });
    footer = "  ctrl + c again to quit";   // Codex's words
    expect(await g.admit({ type: "keys", keys: ["C-c"] })).toMatchObject({ ok: false, key: "a second Ctrl-C" });
    expect(talkLine({ why: "leave", key: "a second Ctrl-C" }, "x")).toBe("Talk doesn't send a second Ctrl-C, which would leave a command line behind. Switch to Full terminal if you mean it.");
  });

  it("a Ctrl-C under a second after one that passed, at an idle prompt, is held back; while work runs, both pass", async () => {
    let t = 1_000_000, screen = composer("❯ ");
    const idle = new TalkGate({ foreground: async () => "claude", screen: async () => screen, composer: async () => "" }, () => t);
    expect(await idle.admit({ type: "keys", keys: ["C-c"] })).toEqual({ ok: true });
    t += 300;
    expect(await idle.admit({ type: "keys", keys: ["C-c"] })).toEqual({ ok: false, why: "leave", key: "a second Ctrl-C" });
    t += 2000;
    expect(await idle.admit({ type: "keys", keys: ["C-c"] })).toEqual({ ok: true });   // a second later: one Ctrl-C again
    // Two in one frame, as no person types them: the second is held back, and so is the frame.
    t += 5000;
    expect(await idle.admit({ type: "keys", keys: ["C-c", "C-c"] })).toMatchObject({ ok: false, key: "a second Ctrl-C" });
    // Working: "esc to interrupt" on screen, so Ctrl-C stops the work, twice if need be.
    t += 5000; screen = composer("❯ ", "  ✻ Thinking… (esc to interrupt)");
    expect(await idle.admit({ type: "keys", keys: ["C-c"] })).toEqual({ ok: true });
    t += 200;
    expect(await idle.admit({ type: "keys", keys: ["C-c"] })).toEqual({ ok: true });
    // Something typed in the composer: Ctrl-C clears it (Claude Code), so a quick second one passes too.
    const typed = new TalkGate({ foreground: async () => "claude", screen: async () => composer("❯ draft"), composer: async () => "draft" }, () => t);
    expect(await typed.admit({ type: "keys", keys: ["C-c"] })).toEqual({ ok: true });
    expect(await typed.admit({ type: "keys", keys: ["C-c"] })).toEqual({ ok: true });
  });

  it("after a first Ctrl-C the composer reader may say unknown: that counts as idle, so a quick second one is still held back", async () => {
    let t = 5_000_000;
    const g = new TalkGate({ foreground: async () => "claude", screen: async () => composer("❯ "), composer: async () => null }, () => t);
    expect(await g.admit({ type: "keys", keys: ["C-c"] })).toEqual({ ok: true });
    t += 0;
    expect(await g.admit({ type: "keys", keys: ["C-c"] })).toEqual({ ok: false, why: "leave", key: "a second Ctrl-C" });
  });

  it("a foreground read that fails keeps what was last read: a shell in front stays view-only when tmux stalls", async () => {
    let fg: string | null = "claude";
    const g = new TalkGate({ ...probe(), foreground: async () => fg });
    expect(await g.admit({ type: "text", text: "hi" })).toEqual({ ok: true });
    fg = "zsh";
    expect(await g.admit({ type: "text", text: "ls" })).toEqual({ ok: false, why: "quit" });
    fg = null;   // unreadable now
    expect(await g.admit({ type: "text", text: "ls" })).toEqual({ ok: false, why: "quit" });
    // Never read at all: nothing is known to be in front, so nothing is sent until a read works (the quit agent's shell isn't typed into).
    expect(await new TalkGate(probe({ fg: null })).admit({ type: "text", text: "rm -rf ~/x\r" })).toEqual({ ok: false, why: "unread" });
  });

  it("Backspace releases a held ! line (nothing reached the composer), so the next line starts clean", async () => {
    const g = new TalkGate(probe());
    expect(await g.admit({ type: "text", text: "!" })).toEqual({ ok: false, why: "bang" });
    expect(await g.admit({ type: "keys", keys: ["BSpace"] })).toEqual({ ok: true });
    expect(await g.admit({ type: "text", text: "hello\r" })).toEqual({ ok: true });
    const h = new TalkGate(probe());
    await h.admit({ type: "text", text: "!" });
    expect(await h.admit({ type: "text", text: "\x7fhi" })).toEqual({ ok: true });
  });

  it("a ! where this viewer's line is unknown is refused when the composer shows nothing typed", async () => {
    let shown: string | null = "";
    const g = new TalkGate({ ...probe(), composer: async () => shown });
    await g.admit({ type: "keys", keys: ["Up"] });
    expect(await g.admit({ type: "text", text: "!" })).toEqual({ ok: false, why: "bang" });
    const h = new TalkGate({ ...probe(), composer: async () => shown });
    await h.admit({ type: "keys", keys: ["Up"] });
    shown = "make it so";
    expect(await h.admit({ type: "text", text: "!" })).toEqual({ ok: true });   // the end of a line, not its start
    shown = null;
    // The composer reader can't say (Codex's, often): the prompt row on the screen does. Empty there, it starts the line.
    const u = new TalkGate({ ...probe(), composer: async () => shown });
    await u.admit({ type: "keys", keys: ["Up"] });
    expect(await u.admit({ type: "text", text: "!" })).toEqual({ ok: false, why: "bang" });
    // Text on the prompt row: the end of a line.
    const v = new TalkGate({ ...probe({ screen: composer("❯ make it so") }), composer: async () => null });
    await v.admit({ type: "keys", keys: ["Up"] });
    expect(await v.admit({ type: "text", text: "!" })).toEqual({ ok: true });
    // Neither the composer nor its prompt row can be read: the line isn't known to start there, so the ! goes, as typing does when its
    // input can't be read (an unknown composer is never taken as known empty). Only a positively empty composer or prompt row (above) holds it.
    const w = new TalkGate({ ...probe({ screen: null }), composer: async () => null });
    await w.admit({ type: "keys", keys: ["Up"] });
    expect(await w.admit({ type: "text", text: "!" })).toEqual({ ok: true });
    // The screen is read but draws no prompt row (the agent is redrawing): the same.
    const x = new TalkGate({ ...probe({ screen: "Claude Code is drawing\n" }), composer: async () => null });
    await x.admit({ type: "keys", keys: ["Up"] });
    expect(await x.admit({ type: "text", text: "!" })).toEqual({ ok: true });
  });

  it("the terminal's focus reports (ESC [ I, ESC [ O) aren't typing: they pass and leave this viewer's line as it was, so a ! after them still starts it", async () => {
    // Codex and Claude Code turn focus events on; xterm answers a focus change with these, as input. They used to make the line unknown,
    // and with Codex's composer unreadable the next ! reached its input and opened shell mode.
    const g = new TalkGate({ ...probe({ fg: "codex", screen: null }), composer: async () => null });
    expect(await g.admit({ type: "text", text: "\x1b[I" })).toEqual({ ok: true });
    expect(await g.admit({ type: "text", text: "\x1b[O" })).toEqual({ ok: true });
    expect(await g.admit({ type: "keys", keys: ["!"] })).toEqual({ ok: false, why: "bang" });
    expect(await g.admit({ type: "keys", keys: ["l"] })).toEqual({ ok: false, why: "bang", quiet: true });
    expect(await g.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: false, why: "bang", quiet: true });
  });

  it("a line refused at its Enter is still in the agent's input: the refusal says so (clear), and clear() empties it, checked on the screen", async () => {
    // "/exit" typed key by key reaches the composer (only its Enter leaves); at Enter it's refused, and the line is left in the agent's
    // input, where the next message delivered to the agent would be typed onto it and submitted with it.
    let box = "";
    const screen = () => composer(`❯ ${box}`);
    const g = new TalkGate({ foreground: async () => "claude", screen: async () => screen(), composer: async () => ({ text: box, at: box.length }) });
    for (const ch of "/exit") { expect(await g.admit({ type: "text", text: ch })).toEqual({ ok: true }); box += ch; }
    expect(await g.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: false, why: "leave", key: "/exit", clear: true });
    const sent: string[][] = [];
    expect(await g.clear(async (keys) => { sent.push(keys); if (keys.includes("C-u")) box = ""; }, { settleMs: 0 })).toEqual({ cleared: true, text: "/exit" });
    // End first: Ctrl-U deletes only to the cursor's left, so a cursor moved back would keep the line's tail.
    expect(sent[0]).toEqual(["C-e", "C-u"]);
    expect(box).toBe("");
    // A line that won't clear (the keys don't reach it) is said as not cleared, never taken as clear.
    box = "";
    for (const ch of "/exit") { await g.admit({ type: "text", text: ch }); box += ch; }
    await g.admit({ type: "keys", keys: ["Enter"] });
    expect(await g.clear(async () => {}, { settleMs: 0 })).toEqual({ cleared: false, left: "unread", text: "/exit" });
  });

  // A cleanup key can reach the pane and still report failure (the write's answer was lost). The gate mustn't go on tracking the
  // refused line then: the next "!" starts a line in an input that may be empty, and it opens shell mode there.
  it.each([["succeeds", false], ["reaches the pane but reports failure", true]])("after a cleanup whose Ctrl-U %s, a line-start ! is refused", async (_label, fails) => {
    let box = "";
    const g = new TalkGate({ foreground: async () => "claude", screen: async () => composer(`❯ ${box}`), composer: async () => ({ text: box, at: box.length }) });
    for (const ch of "/exit") { await g.admit({ type: "text", text: ch }); box += ch; }
    expect(await g.admit({ type: "keys", keys: ["Enter"] })).toMatchObject({ ok: false, why: "leave", clear: true });
    const cleanup = g.clear(async (keys) => {
      if (keys.includes("C-u")) { box = ""; if (fails) throw Object.assign(new Error("not confirmed"), { inputIssued: undefined }); }
    }, { settleMs: 0 });
    if (fails) await expect(cleanup).rejects.toThrow("not confirmed"); else expect(await cleanup).toMatchObject({ cleared: true });
    expect(await g.admit({ type: "text", text: "!" })).toEqual({ ok: false, why: "bang" });
  });

  it("clear() removes only the refused line: another viewer's newer draft stays, and nothing is sent (changed)", async () => {
    let box = "";
    const g = new TalkGate({ foreground: async () => "claude", screen: async () => composer(`❯ ${box}`), composer: async () => ({ text: box, at: box.length }) });
    for (const ch of "/exit") { await g.admit({ type: "text", text: ch }); box += ch; }
    box = "please review the PR";   // another viewer replaced it before this viewer's Enter
    expect(await g.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: false, why: "leave", key: "/exit", clear: true });
    const sent: string[][] = [];
    const c = await g.clear(async (keys) => { sent.push(keys); }, { settleMs: 0 });
    expect(c).toEqual({ cleared: false, left: "changed", text: "please review the PR" });
    expect(sent).toEqual([]);
    expect(box).toBe("please review the PR");
    expect(clearLine(c)).toContain("left it as it is");
  });

  it("a message that starts with /exit is a person's words: typed key by key, its Enter goes, and nothing is cleared", async () => {
    let box = "";
    const g = new TalkGate({ foreground: async () => "claude", screen: async () => composer(`❯ ${box}`), composer: async () => ({ text: box, at: box.length }) });
    const message = "/exit is broken, look at the log from this morning";
    for (const ch of message) { await g.admit({ type: "text", text: ch }); box += ch; }
    expect(await g.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: true });
  });

  it("clear() re-reads before every key: another viewer's typing between rounds is left as it is, and nothing more is sent", async () => {
    let box = "";
    const g = new TalkGate({ foreground: async () => "claude", screen: async () => composer(`❯ ${box}`), composer: async () => (box === null ? null : { text: box, at: box.length }) });
    for (const ch of "/exit") { await g.admit({ type: "text", text: ch }); box += ch; }
    expect(await g.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: false, why: "leave", key: "/exit", clear: true });
    const sent: string[][] = [];
    // The first End/Ctrl-U clears /exit; before the next read, another viewer types a draft of their own.
    const c = await g.clear(async (keys) => { sent.push(keys); if (keys.includes("C-u")) box = "keep my draft"; }, { settleMs: 0 });
    expect(c).toEqual({ cleared: false, left: "changed", text: "keep my draft" });
    expect(sent).toEqual([["C-e", "C-u"]], "no Backspace or Ctrl-U into their draft");
    expect(box).toBe("keep my draft");
    expect(clearLine(c)).toBe(`The agent's input holds something else now: "keep my draft", so Talk left it as it is. The next message would be added to it.`);
  });

  // R2-F1: a prefix of the refused line isn't Talk's. After End/Ctrl-U took a one-line "/exit", nothing of it can be left, so another
  // viewer's "/e" typed into the emptied box is theirs: no Backspace or Ctrl-U into it, and it's said as changed.
  it("clear() takes no prefix for its own: another viewer's \"/e\" after the first clear is left as it is, and nothing more is sent", async () => {
    let box = "";
    const g = new TalkGate({ foreground: async () => "claude", screen: async () => composer(`❯ ${box}`), composer: async () => ({ text: box, at: box.length }) });
    for (const ch of "/exit") { await g.admit({ type: "text", text: ch }); box += ch; }
    expect(await g.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: false, why: "leave", key: "/exit", clear: true });
    const sent: string[][] = [];
    const c = await g.clear(async (keys) => { sent.push(keys); if (keys.includes("C-u")) box = "/e"; }, { settleMs: 0 });
    expect(c).toEqual({ cleared: false, left: "changed", text: "/e" });
    expect(sent).toEqual([["C-e", "C-u"]]);
    expect(box).toBe("/e");
  });
  // R2-F1, the read-to-write gap: each destructive key is sent only while the input still holds exactly what cleanup is removing,
  // checked in the same slot of the pane's input queue as the write. An edit queued between cleanup's look and its key lands first,
  // so that check sees it, and the key isn't sent: the edit survives.
  it("clear() binds each key to the input still being the refused line: an edit that lands between the look and the key survives", async () => {
    let box = "";
    const g = new TalkGate({ foreground: async () => "claude", screen: async () => composer(`❯ ${box}`), composer: async () => ({ text: box, at: box.length }) });
    for (const ch of "/exit") { await g.admit({ type: "text", text: ch }); box += ch; }
    expect(await g.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: false, why: "leave", key: "/exit", clear: true });
    const sent: string[][] = [];
    // The pane's input queue: another viewer's keystroke was queued after cleanup's look, so it runs before cleanup's key, and the key's
    // own check runs after it, in the key's slot.
    const c = await g.clear(async (keys, stillOurs) => {
      box = `${box}!`;
      if (stillOurs && !(await stillOurs())) return false;
      sent.push(keys); if (keys.includes("C-u")) box = "";
      return true;
    }, { settleMs: 0 });
    expect(c).toEqual({ cleared: false, left: "changed", text: "/exit!" });
    expect(sent).toEqual([]);
    expect(box).toBe("/exit!");
  });
  // A several-line draft still clears line by line, each key checked against the exact remainder it expects.
  it("clear() with the key check still empties a draft of several lines", async () => {
    let lines = ["first line\\", "/exit"];
    const text = () => lines.join("\n");
    const g = new TalkGate({ foreground: async () => "claude", screen: async () => composer(`❯ ${lines.at(-1) ?? ""}`), composer: async () => ({ text: text(), at: text().length }) });
    for (const ch of "/exit") await g.admit({ type: "text", text: ch });
    (g as unknown as { refused: string }).refused = text();
    const checked: boolean[] = [];
    const cleared = await g.clear(async (keys, stillOurs) => {
      if (stillOurs) { const ok = await stillOurs(); checked.push(ok); if (!ok) return false; }
      for (const k of keys) {
        if (k === "C-u") lines[lines.length - 1] = "";
        if (k === "BSpace") { const last = lines.pop() ?? ""; if (lines.length) lines[lines.length - 1] = `${lines.at(-1)!.replace(/\\$/, "")}${last}`; else lines = [last.slice(0, -1)]; }
      }
      return true;
    }, { settleMs: 0 });
    expect(cleared).toEqual({ cleared: true, text: "first line\\\n/exit" });
    expect(text()).toBe("");
    expect(checked.length).toBeGreaterThan(0);
    expect(checked.every(Boolean)).toBe(true);
  });

  // R3-F1: a broker write isn't on the screen until the harness redraws it, so a screen read can't acknowledge another viewer's edit.
  // Cleanup's authority ends when any other viewer writes to the pane after the refusal, whether or not that edit is drawn yet. Here B's
  // "!" goes through the pane's input queue and completes while the capture still shows the frame from before it; the pane consumes its
  // input in order afterwards. No cleanup key follows B's edit, and the clear is said as stopped.
  describe("cleanup through the pane's input queue (the real broker)", () => {
    const rig = () => {
      let frame = "/exit";
      const writes: string[] = [];
      const tmux = {
        hasSession: async () => true, setWindowOption: async () => ({ ok: true }), startPipePane: async () => ({ ok: true }),
        stopPipePane: async () => ({ ok: true }), resizeWindow: async () => ({ ok: true }), capturePaneContent: async () => composer(`❯ ${frame}`),
        sendKeys: async (_n: string, keys: string[]) => { writes.push(keys.join(" ")); return { ok: true as const }; },
        sendText: async (_n: string, text: string) => { writes.push(text); return { ok: true as const }; },
      };
      const broker = new TerminalSessionBroker("dev@rig", tmux as never, { pollMs: 1000 });
      const gate = new TalkGate({ foreground: async () => "claude", screen: async () => composer(`❯ ${frame}`), composer: async () => ({ text: frame, at: frame.length }) });
      return { broker, gate, writes, setFrame: (f: string) => { frame = f; } };
    };
    // A line rebuilt from the input as read (a draft typed in Full terminal) plus this frame's keys isn't this viewer's own: cleanup leaves it.
    it("a refused line rebuilt from a draft already in the input isn't cleared: only this frame's keys were typed here", async () => {
      const { broker, gate, writes } = rig();
      gate.bypassed();   // "/exit" was typed in Full terminal
      expect(await gate.admit({ type: "keys", keys: ["Space", "Enter"] })).toMatchObject({ ok: false, why: "leave", key: "/exit", clear: true });
      const c = await gate.clear(brokerCleanupSend(broker, "viewer-a", broker.writeMark()), { settleMs: 0 });
      expect(writes).toEqual([]);
      expect(c).toMatchObject({ cleared: false, left: "changed", untyped: true });
    });
    // The refused line may be written but not drawn yet: an input that still reads empty after a settle isn't said as cleared.
    it("a refused line the input never shows, after a settle, is said as not confirmed, never as cleared", async () => {
      const { broker, gate, writes, setFrame } = rig();
      for (const ch of "/exit") await gate.admit({ type: "text", text: ch });
      expect(await gate.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: false, why: "leave", key: "/exit", clear: true });
      setFrame("");   // the capture still shows the frame before "/exit" was drawn
      const c = await gate.clear(brokerCleanupSend(broker, "viewer-a", broker.writeMark()), { settleMs: 0 });
      expect(writes).toEqual([]);
      expect(c).toMatchObject({ cleared: false, left: "unread", text: "/exit" });
    });
    it("another viewer's write after the refusal, not yet drawn: no cleanup key follows it, and the clear is said as stopped", async () => {
      const { broker, gate, writes } = rig();
      for (const ch of "/exit") await gate.admit({ type: "text", text: ch });
      expect(await gate.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: false, why: "leave", key: "/exit", clear: true });
      const mark = broker.writeMark();
      await broker.input({ type: "text", text: "!" }, undefined, "viewer-b");   // written; the capture still shows "/exit"
      const c = await gate.clear(brokerCleanupSend(broker, "viewer-a", mark), { settleMs: 0 });
      expect(writes).toEqual(["!"]);
      expect(c).toEqual({ cleared: false, left: "interrupted", text: "/exit" });
      expect(clearLine(c)).toBe(`Someone else typed into the agent's input while Talk was clearing that line, so Talk stopped: it may still hold "/exit". Clear it (Ctrl-U) before anything else is sent.`);
    });
    it("another viewer's write during the draft, before the refusal, however old: cleanup doesn't start (the mark is the line's start)", async () => {
      const { broker, gate, writes } = rig();
      const lineStart = broker.writeMark();
      for (const ch of "/exit") await gate.admit({ type: "text", text: ch });
      await broker.input({ type: "text", text: "x" }, undefined, "viewer-b");
      expect(await gate.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: false, why: "leave", key: "/exit", clear: true });
      const c = await gate.clear(brokerCleanupSend(broker, "viewer-a", lineStart), { settleMs: 0 });
      expect(writes).toEqual(["x"]);
      expect(c).toMatchObject({ cleared: false, left: "interrupted" });
    });
    it("control: with no other viewer writing, cleanup's keys go through the queue and the line is cleared", async () => {
      const { broker, gate, writes, setFrame } = rig();
      for (const ch of "/exit") await gate.admit({ type: "text", text: ch });
      expect(await gate.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: false, why: "leave", key: "/exit", clear: true });
      const send = brokerCleanupSend(broker, "viewer-a", broker.writeMark());
      const c = await gate.clear(async (keys, stillOurs) => { const w = await send(keys, stillOurs); if (w === true && keys.includes("C-u")) setFrame(""); return w; }, { settleMs: 0 });
      expect(writes).toEqual(["C-e C-u"]);
      expect(c).toEqual({ cleared: true, text: "/exit" });
    });
  });

  it("clear() stops when the input can't be read after a partial clear: nothing more is sent, and it isn't said as cleared", async () => {
    let lines: string[] | null = ["first line\\", "/exit"];
    const text = () => (lines === null ? null : lines.join("\n"));
    const g = new TalkGate({ foreground: async () => "claude", screen: async () => composer(`❯ ${lines?.at(-1) ?? ""}`), composer: async () => { const t = text(); return t === null ? null : { text: t, at: t.length }; } });
    for (const ch of "/exit") await g.admit({ type: "text", text: ch });
    (g as unknown as { refused: string }).refused = text()!;
    const sent: string[][] = [];
    const c = await g.clear(async (keys) => { sent.push(keys); if (keys.includes("C-u")) lines = null; }, { settleMs: 0 });
    expect(c).toEqual({ cleared: false, left: "unread", text: "first line\\\n/exit" });
    expect(sent).toEqual([["C-e", "C-u"]]);
  });

  it("clear() never says cleared when it can't tell: an unreadable input sends nothing; an empty prompt row alone isn't an empty input", async () => {
    // The composer reader can't read it: nothing is sent, and the notice keeps the refused line.
    const u = new TalkGate({ foreground: async () => "codex", screen: async () => composer("❯ /exit"), composer: async () => null });
    for (const ch of "/exit") await u.admit({ type: "text", text: ch });
    await u.admit({ type: "keys", keys: ["Enter"] });
    const sent: string[][] = [];
    const c = await u.clear(async (keys) => { sent.push(keys); }, { settleMs: 0 });
    expect(c).toEqual({ cleared: false, left: "unread", text: "/exit" });
    expect(sent).toEqual([]);
    expect(clearLine(c)).toContain("may still be in the agent's input");
    // A continuation draft whose prompt row reads empty while the reader still has its first line: not cleared.
    let lines = ["first line\\", "/exit"];
    const m = new TalkGate({ foreground: async () => "claude", screen: async () => composer("❯ "), composer: async () => ({ text: lines.join("\n"), at: 0 }) });
    (m as unknown as { refused: string }).refused = lines.join("\n");
    const stuck = await m.clear(async (keys) => { if (keys.includes("C-u")) lines = ["first line\\", ""]; }, { settleMs: 0 });
    expect(stuck.cleared).toBe(false);
    // The screen can't be read after the keys (shell mode unknown): not cleared either.
    let box = "/exit";
    const n = new TalkGate({ foreground: async () => "claude", screen: async () => (box ? composer(`❯ ${box}`) : null), composer: async () => ({ text: box, at: box.length }) });
    for (const ch of "/exit") await n.admit({ type: "text", text: ch });
    await n.admit({ type: "keys", keys: ["Enter"] });
    expect((await n.clear(async (keys) => { if (keys.includes("C-u")) box = ""; }, { settleMs: 0 })).cleared).toBe(false);
  });

  it("a fresh viewer (a reconnect) whose Enter is refused on a line already in the input: told it's there, and it isn't cleared (not typed here)", async () => {
    const box = "/exit";   // left in the input before this viewer opened
    const g = new TalkGate({ foreground: async () => "claude", screen: async () => composer(`❯ ${box}`), composer: async () => ({ text: box, at: box.length }) });
    expect(await g.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: false, why: "leave", key: "/exit", clear: true });
    const sent: string[][] = [];
    const c = await g.clear(async (keys) => { sent.push(keys); }, { settleMs: 0 });
    expect(c).toEqual({ cleared: false, left: "changed", text: "/exit", untyped: true });
    expect(sent).toEqual([]);
    expect(clearLine(c)).toBe(`The agent's input holds a line that wasn't typed here: "/exit", so Talk left it as it is. The next message would be added to it.`);
  });

  it("Codex's shell mode read from the screen (a \"!\" that didn't start this viewer's line): refused, and left as it is, never cleared", async () => {
    const screen = ["› earlier", "", "! touch /tmp/x", "", "  model · ~/p", `${" ".repeat(52)}Shell mode`].join("\n");
    const g = new TalkGate({ foreground: async () => "codex", screen: async () => screen, composer: async () => ({ text: "touch /tmp/x", at: 12 }) });
    await g.admit({ type: "keys", keys: ["Up"] });
    expect(await g.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: false, why: "bang", clear: true });
    const sent: string[][] = [];
    expect(await g.clear(async (keys) => { sent.push(keys); }, { settleMs: 0 })).toEqual({ cleared: false, left: "changed", text: "touch /tmp/x", untyped: true });
    expect(sent).toEqual([]);
  });

  it("clear() empties a draft of several lines: each round clears a line, and Backspace joins the line before it", async () => {
    let lines = ["first line\\", "/exit"];   // Claude Code's "\" continuation: two lines in one draft
    const text = () => lines.join("\n");
    const g = new TalkGate({ foreground: async () => "claude", screen: async () => composer(`❯ ${lines.at(-1) ?? ""}`), composer: async () => ({ text: text(), at: text().length }) });
    for (const ch of "/exit") await g.admit({ type: "text", text: ch });
    // What the refusal judged is the whole draft as read (this viewer's own line here is the last line only), so say it was read.
    (g as unknown as { refused: string }).refused = text();
    const cleared = await g.clear(async (keys) => {
      for (const k of keys) {
        if (k === "C-u") lines[lines.length - 1] = "";
        if (k === "BSpace") { const last = lines.pop() ?? ""; if (lines.length) lines[lines.length - 1] = `${lines.at(-1)!.replace(/\\$/, "")}${last}`; else lines = [last.slice(0, -1)]; }
      }
    }, { settleMs: 0 });
    expect(cleared).toEqual({ cleared: true, text: "first line\\\n/exit" });
    expect(text()).toBe("");
  });

  it("front() says what's in front of the pane, so a tab can say an agent quit before anyone types", async () => {
    let fg: string | null = "claude";
    const g = new TalkGate({ ...probe(), foreground: async () => fg });
    expect(await g.front()).toEqual({ shell: false });
    fg = "-zsh";
    expect(await g.front()).toEqual({ shell: true, why: "quit" });
    expect(await new TalkGate(probe({ fg: "bash" })).front()).toEqual({ shell: true, why: "plain" });
    expect(await new TalkGate(probe({ fg: null })).front()).toEqual({ shell: true, why: "unread" });
  });

  it("says why in one line each, naming this machine and the key", () => {
    expect(TALK_WORDS.plain).toBe("A plain terminal is view-only in Talk. Full terminal lets you type.");
    expect(talkLine({ why: "bang" }, "Mac mini")).toBe("Talk doesn't send lines that start with ! (they'd run on Mac mini directly). Switch to Full terminal to run it.");
    expect(talkLine({ why: "leave", key: "Ctrl-D" }, "Mac mini")).toBe("Talk doesn't send Ctrl-D, which would leave a command line behind. Switch to Full terminal if you mean it.");
    expect(talkLine({ why: "quit" }, "Mac mini")).toBe("The agent has quit, so this is now a plain command line. Restart it to talk to it again, or switch to Full terminal to type.");
  });
});

describe("TalkGate: review round (Codex lines, literal keys, blank rows, ordinary typing)", () => {
  // Codex draws a submitted line plainly: "› !cmd", no shell-mode glyph, and runs any line starting with "!".
  const codex = (input: string) => ["• Ran tests", "", `› ${input}`, "", "  ? for shortcuts"].join("\n");
  it("a Ctrl-U then a Ctrl-C in one frame on a Codex draft: held back while the line is still known empty at the Ctrl-C", async () => {
    // CodeRabbit on #5770: Ctrl-U cleared the draft, then the Ctrl-C was checked against the draft the screen still showed, and quit Codex.
    // The composer as Codex's reader gives it: its text and where its cursor is (here at the end, where typing leaves it).
    const draft = (at: number | null = 11) => new TalkGate({ ...probe({ fg: "codex", screen: codex("draft words") }), composer: async () => (at === null ? "draft words" : { text: "draft words", at }) });
    expect(await draft().admit({ type: "keys", keys: ["C-u", "C-c"] })).toEqual({ ok: false, why: "leave", key: "Ctrl-C" });
    expect(await draft().admit({ type: "text", text: "\x15\x03" })).toEqual({ ok: false, why: "leave", key: "Ctrl-C" });
    // Typed then deleted after the clear: still known empty, still held.
    expect(await draft().admit({ type: "keys", keys: ["C-u", "a", "BSpace", "C-c"] })).toEqual({ ok: false, why: "leave", key: "Ctrl-C" });
    // A later edit ends the clear's proof. History (Up) makes the line unknown, and unknown is never taken as empty: judged on the screen.
    expect(await draft().admit({ type: "keys", keys: ["C-u", "Up", "C-c"] })).toEqual({ ok: true });
    // Typing after the clear leaves a draft: that Ctrl-C clears it, and passes.
    expect(await draft().admit({ type: "keys", keys: ["C-u", "a", "C-c"] })).toEqual({ ok: true });
    // An Enter after the clear ends it too: the Ctrl-C after a sent line interrupts as before.
    expect(await draft().admit({ type: "keys", keys: ["C-u", "h", "i", "Enter", "C-c"] })).toEqual({ ok: true });
    // A Ctrl-C alone on that draft still passes: it clears the draft, and Codex stays.
    expect(await draft().admit({ type: "keys", keys: ["C-c"] })).toEqual({ ok: true });
    // Ctrl-U deletes only from the cursor back to the line's start (CodeRabbit on #5770): with the cursor at 0 the draft stays, so the Ctrl-C
    // after it clears that draft and passes. Text after the cursor, typed before it in this frame, changes nothing after it.
    expect(await draft(0).admit({ type: "keys", keys: ["C-u", "C-c"] })).toEqual({ ok: true });
    expect(await draft(5).admit({ type: "keys", keys: ["x", "C-u", "C-c"] })).toEqual({ ok: true }, "' words' is still after the cursor");
    // A cursor that can't be read: not known empty, so the Ctrl-C is judged as it was, and passes on a draft (an unknown composer is never
    // taken as empty).
    expect(await draft(null).admit({ type: "keys", keys: ["C-u", "C-c"] })).toEqual({ ok: true });
    // Named limit: a Backspace on a line this viewer didn't type (here a one-character draft from before Talk), then a Ctrl-C in the same
    // frame, is judged on the screen read before the frame, so it passes. Studio sends one key per frame, which reads the screen after it.
    const b = new TalkGate({ ...probe({ fg: "codex", screen: codex("x") }), composer: async () => "x" });
    expect(await b.admit({ type: "keys", keys: ["BSpace", "C-c"] })).toEqual({ ok: true });
  });
  it("C1: Enter is refused when the line the agent would run starts with !, whichever harness drew it", async () => {
    // P1: history brings back a ! line, then Enter.
    let shown: string | null = "";
    const g = new TalkGate({ ...probe({ fg: "codex", screen: codex("") }), composer: async () => shown });
    expect(await g.admit({ type: "keys", keys: ["Up"] })).toEqual({ ok: true });
    shown = "!touch /tmp/x";
    expect(await g.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: false, why: "bang", clear: true });
    // P2: "touch …", Home, "!", Enter: the ! isn't the start of what was typed, but it's the start of the line.
    shown = "";
    const h = new TalkGate({ ...probe({ fg: "codex", screen: codex("") }), composer: async () => shown });
    for (const ch of "touch /tmp/x") expect(await h.admit({ type: "text", text: ch })).toEqual({ ok: true });
    shown = "touch /tmp/x";
    expect(await h.admit({ type: "keys", keys: ["Home"] })).toEqual({ ok: true });
    expect(await h.admit({ type: "text", text: "!" })).toEqual({ ok: true });
    shown = "!touch /tmp/x";
    expect(await h.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: false, why: "bang", clear: true });
    // With no composer reader, the prompt row on the screen says the same. A fresh viewer: the line is already in the input, so the refusal
    // asks for the clear (which reads the input first, and here can't, so it says the line may still be there).
    expect(await new TalkGate(probe({ fg: "codex", screen: composer("❯ !touch /tmp/x") })).admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: false, why: "bang", clear: true });
  });

  it("S1: a key string that isn't a tmux key name is typed literally, so it's judged as text; ^D is Ctrl-D", async () => {
    // P3
    expect(await new TalkGate(probe()).admit({ type: "keys", keys: ["!", "t", "o", "u", "c", "h", "Space", "/", "t", "m", "p", "/", "x", "Enter"] }))
      .toEqual({ ok: false, why: "bang" });
    expect(await new TalkGate(probe()).admit({ type: "keys", keys: ["!touch /tmp/x", "Enter"] })).toEqual({ ok: false, why: "bang" });
    expect(await new TalkGate(probe()).admit({ type: "keys", keys: ["/exit", "Enter"] })).toEqual({ ok: false, why: "leave", key: "/exit" });
    expect(await new TalkGate(probe()).admit({ type: "keys", keys: ["^D"] })).toEqual({ ok: false, why: "leave", key: "Ctrl-D" });
    expect(await new TalkGate(probe()).admit({ type: "keys", keys: ["C-D"] })).toEqual({ ok: false, why: "leave", key: "Ctrl-D" });
    // P4: Ctrl-W empties the line inside this same frame, so the ! after it can't be checked against the screen read before the frame.
    expect(await new TalkGate(probe()).admit({ type: "text", text: "x\x17!ls\r" })).toEqual({ ok: false, why: "bang" });
    expect(await new TalkGate(probe()).admit({ type: "keys", keys: ["x", "C-w", "!", "Enter"] })).toEqual({ ok: false, why: "bang" });
    // Ordinary keys still pass.
    expect(await new TalkGate(probe()).admit({ type: "keys", keys: ["h", "i", "Space", "!", "Enter"] })).toEqual({ ok: true });
  });

  it("S2: the second-Ctrl-C prompt is seen with blank rows under the agent's box", async () => {
    const armed = composer("❯ ", "  Press Ctrl-C again to exit") + "\n".repeat(15);
    let t = 0;
    const g = new TalkGate({ ...probe({ screen: armed }), composer: async () => "" }, () => t);
    t = 1200;
    expect(await g.admit({ type: "keys", keys: ["C-c"] })).toEqual({ ok: false, why: "leave", key: "a second Ctrl-C" });
  });

  it("S3: ordinary typing isn't swallowed: a pasted later line starting !, a continued line, a draft after one Esc", async () => {
    // P5: inside a bracketed paste a newline isn't Enter, so only the paste's first character could open shell mode.
    expect(await new TalkGate(probe()).admit({ type: "text", text: "\x1b[200~see this:\n![diagram](a.png)\x1b[201~" })).toEqual({ ok: true });
    // P6: Claude Code's "\" + Enter continues the same message.
    const g = new TalkGate({ ...probe(), composer: async () => "first" });
    for (const ch of "first\\") await g.admit({ type: "text", text: ch });
    expect(await g.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: true });
    expect(await g.admit({ type: "text", text: "!important" })).toEqual({ ok: true });
    // P7: a single Esc keeps the draft, so a ! after it isn't a line start (the composer says so).
    const h = new TalkGate({ ...probe(), composer: async () => "hello" });
    for (const ch of "hello") await h.admit({ type: "text", text: ch });
    expect(await h.admit({ type: "keys", keys: ["Escape"] })).toEqual({ ok: true });
    expect(await h.admit({ type: "text", text: "!" })).toEqual({ ok: true });
    expect(await h.admit({ type: "text", text: " world" })).toEqual({ ok: true });
  });

  it("an Enter in the same frame that made the line unknown can't be checked against the screen, so the frame isn't sent", async () => {
    const g = () => new TalkGate({ ...probe(), composer: async () => "" });
    expect(await g().admit({ type: "text", text: "\x01/exit\r" })).toEqual({ ok: false, why: "unchecked" });
    expect(await g().admit({ type: "keys", keys: ["KP/", "exit", "Enter"] })).toEqual({ ok: false, why: "unchecked" });
    expect(await g().admit({ type: "keys", keys: ["Up", "Enter"] })).toEqual({ ok: false, why: "unchecked" });
    // One key per frame, as Studio sends them: the Enter reads the screen after the Up.
    let shown: string | null = "";
    const h = new TalkGate({ ...probe(), composer: async () => shown });
    expect(await h.admit({ type: "keys", keys: ["Up"] })).toEqual({ ok: true });
    shown = "what changed?";
    expect(await h.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: true });
    // A known line in the same frame still submits.
    expect(await g().admit({ type: "text", text: "hello\r" })).toEqual({ ok: true });
  });

  it("leave commands in any case, or with a full-width slash", async () => {
    expect(await new TalkGate(probe()).admit({ type: "text", text: "/EXIT\r" })).toEqual({ ok: false, why: "leave", key: "/exit" });
    expect(await new TalkGate(probe()).admit({ type: "text", text: "\uff0fquit\r" })).toEqual({ ok: false, why: "leave", key: "/quit" });
  });
});

describe("terminal mode", () => {
  it("Talk isn't available in this release: always Full terminal, a saved Talk isn't applied, and Talk can't be turned on", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "tmode-"));
    try {
      expect(readTerminalMode(home)).toEqual({ mode: "full", by: null, at: null });
      fs.writeFileSync(path.join(home, "terminal-mode.json"), JSON.stringify({ mode: "talk", by: "maya@external", at: "2026-12-25T08:00:00.000Z" }));
      expect(readTerminalMode(home)).toEqual({ mode: "full", by: null, at: null });
      expect(() => writeTerminalMode("talk", "maya@external", home)).toThrow(expect.objectContaining({ code: "talk_unavailable" }));
      expect(JSON.parse(fs.readFileSync(path.join(home, "terminal-mode.json"), "utf8")).by).toBe("maya@external");
      expect(writeTerminalMode("full", "maya@external", home).mode).toBe("full");
      expect(() => writeTerminalMode("open" as never, null, home)).toThrow(expect.objectContaining({ code: "bad_mode" }));
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
});

describe("TalkGate: Codex's own shell mode (Codex CLI 0.171, walked 12-26)", () => {
  // Codex's shell mode, as tmux captures it: the "›" glyph becomes a bold red "!" with the line after it, and a right-aligned "Shell mode"
  // under the status row. Above it, the history still holds earlier "›" rows.
  const history = ["› Reply with just the word second, nothing else.", "", "• second", "", "  Worked for 6s • 09:28", ""];
  const status = "  model-x default · ~/project · Confirm identity";
  const codexScreen = (row: string, label = true) => [...history, row, "", status, ...(label ? [`${" ".repeat(52)}Shell mode`] : [])].join("\n");

  it("composerShellMode reads Codex's shell mode: its ! prompt row, or its Shell mode label", () => {
    expect(composerShellMode(codexScreen("! touch /tmp/cx-p2a"))).toBe(true);
    expect(composerShellMode(codexScreen("! touch /tmp/cx-p2a", false))).toBe(true);   // the row alone
    expect(composerShellMode(codexScreen("› touch /tmp/cx-p2a", true))).toBe(true);    // the label alone
    expect(composerShellMode(codexScreen("› touch /tmp/cx-p2a", false))).toBe(false);
    // Agent output that starts with "!" above Codex's composer row isn't the input.
    expect(composerShellMode(["• done", "! not the input", "", "› hello", "", status].join("\n"))).toBe(false);
    // Words that merely contain "Shell mode" in a sentence aren't Codex's label.
    expect(composerShellMode(["• Shell mode runs a command directly.", "", "› hello", "", status].join("\n"))).toBe(false);
  });

  it("P2 on Codex: a line, Ctrl-A (or Home), then !, then Enter is refused; the composer reader can't read the ! row", async () => {
    let screen = codexScreen("› ", false);
    const g = new TalkGate({ foreground: async () => "codex", screen: async () => screen, composer: async () => null });
    for (const ch of "touch /tmp/cx-p2a") expect(await g.admit({ type: "text", text: ch })).toEqual({ ok: true });
    screen = codexScreen("› touch /tmp/cx-p2a", false);
    for (const move of ["C-a", "Home"]) {
      const h = new TalkGate({ foreground: async () => "codex", screen: async () => screen, composer: async () => null });
      for (const ch of "touch /tmp/cx-p2a") await h.admit({ type: "text", text: ch });
      screen = codexScreen("› touch /tmp/cx-p2a", false);
      expect(await h.admit({ type: "keys", keys: [move] })).toEqual({ ok: true });
      expect(await h.admit({ type: "text", text: "!" })).toEqual({ ok: true });
      screen = codexScreen("! touch /tmp/cx-p2a");
      expect(await h.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: false, why: "bang", clear: true });
    }
    // An ordinary line on Codex still goes: the history's "›" rows above don't make it a ! line.
    const ok = new TalkGate({ foreground: async () => "codex", screen: async () => codexScreen("› hello", false), composer: async () => null });
    expect(await ok.admit({ type: "keys", keys: ["Up"] })).toEqual({ ok: true });
    expect(await ok.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: true });
  });
});

describe("TalkGate: Codex pass 2 (history ! line, one Ctrl-C quits an idle Codex)", () => {
  const status = "  model-x default · ~/project";
  const codexScreen = (row: string, extra: string[] = []) => ["• Ran it", "", row, "", status, ...extra].join("\n");

  it("P1 on Codex: a ! line brought back from history (Up) shows Codex's shell mode, and Enter is refused", async () => {
    let screen = codexScreen("› ");
    const g = new TalkGate({ foreground: async () => "codex", screen: async () => screen, composer: async () => null });
    expect(await g.admit({ type: "keys", keys: ["Up"] })).toEqual({ ok: true });
    screen = codexScreen("! touch /tmp/cx-hist", [`${" ".repeat(40)}Shell mode`]);
    expect(await g.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: false, why: "bang", clear: true });
  });

  it("one Ctrl-C at Codex's idle, empty composer is refused (it quits Codex); while it works, or with a draft, Ctrl-C passes", async () => {
    let shown: string | null = "", screen = codexScreen("› ");
    const g = new TalkGate({ foreground: async () => "codex", screen: async () => screen, composer: async () => shown });
    expect(await g.admit({ type: "keys", keys: ["C-c"] })).toEqual({ ok: false, why: "leave", key: "Ctrl-C" });
    expect(talkLine({ why: "leave", key: "Ctrl-C" }, "this machine")).toBe(TALK_WORDS.leave("Ctrl-C"));
    // The prompt row says empty when the reader can't read it.
    shown = null;
    expect(await g.admit({ type: "text", text: "\x03" })).toEqual({ ok: false, why: "leave", key: "Ctrl-C" });
    // A draft: Ctrl-C clears it (Codex doesn't quit).
    shown = "half a thought";
    expect(await g.admit({ type: "keys", keys: ["C-c"] })).toEqual({ ok: true });
    // Working: Ctrl-C stops the work.
    shown = ""; screen = codexScreen("› ", ["  esc to interrupt"]);
    expect(await g.admit({ type: "keys", keys: ["C-c"] })).toEqual({ ok: true });
    // Claude Code's first Ctrl-C at an idle prompt still passes (its quit takes a second one).
    const c = new TalkGate({ foreground: async () => "claude", screen: async () => ["─".repeat(40), "❯ ", "─".repeat(40)].join("\n"), composer: async () => "" });
    expect(await c.admit({ type: "keys", keys: ["C-c"] })).toEqual({ ok: true });
  });
});

describe("composerShellMode: a multi-line draft isn't shell mode (review round)", () => {
  it("an indented continuation row starting \"! \" is the draft's words, on Claude Code and Codex alike", () => {
    expect(composerShellMode([RULE, "❯ please check two things:", "  ! the build is red", "  and the docs", RULE, "  ? for shortcuts"].join("\n"))).toBe(false);
    expect(composerShellMode(["• done", "", "› please check:", "  ! the build is red", "", "  model-x default · ~/project"].join("\n"))).toBe(false);
    // Still read: the composer's own row at column 0.
    expect(composerShellMode(["• done", "", "! touch /tmp/x", "", "  model-x default · ~/project"].join("\n"))).toBe(true);
  });
});

describe("TalkGate: Codex streaming its answer (Codex pass 3)", () => {
  it("Ctrl-C passes while Codex is writing (pane output in the last moment), though it draws no 'esc to interrupt' row; quiet and empty, it's refused", async () => {
    let t = 10_000, outAt: number | null = 9_700;   // output 300 ms ago: an answer streaming
    const screen = ["• Once upon a time, a story", "", "› Ask Codex to do anything", "", "  model-x default · ~/project"].join("\n");
    const g = new TalkGate({ foreground: async () => "codex", screen: async () => screen, composer: async () => "", lastOutputAt: () => outAt }, () => t);
    expect(await g.admit({ type: "keys", keys: ["C-c"] })).toEqual({ ok: true });
    // Quiet for a while: idle, so the one Ctrl-C would quit Codex.
    t = 20_000; outAt = 17_000;
    expect(await g.admit({ type: "keys", keys: ["C-c"] })).toEqual({ ok: false, why: "leave", key: "Ctrl-C" });
    // No output reading (an older broker): judged by the screen, as before.
    const h = new TalkGate({ foreground: async () => "codex", screen: async () => screen, composer: async () => "" }, () => t);
    expect(await h.admit({ type: "keys", keys: ["C-c"] })).toEqual({ ok: false, why: "leave", key: "Ctrl-C" });
  });
});

describe("TalkGate + OutputClock: the echo of the person's own keys isn't Codex writing (review round, Codex pass 3)", () => {
  // As terminal-ws drives it: input() when a frame arrives and when it's done, output() for each frame the pane sends this viewer.
  const setup = () => {
    let t = 10_000, composer = "";
    const clock = new OutputClock(() => t);
    const screen = () => ["• done", "", `› ${composer}`, "", "  model-x default · ~/project"].join("\n");
    const g = new TalkGate({ foreground: async () => "codex", screen: async () => screen(), composer: async () => composer, lastOutputAt: () => clock.last() }, () => t);
    clock.opened();
    const send = async (msg: Parameters<TalkGate["admit"]>[0], after: string) => {
      clock.input(); const d = await g.admit(msg); clock.input();
      if (d.ok) composer = after;
      t += 40; clock.output();   // the pane redraws for it
      return d;
    };
    return { clock, g, send, wait: (ms: number) => { t += ms; } };
  };

  it("draft 'hello', Ctrl-C clears it (Codex redraws), Ctrl-C 300 ms later at the empty composer is refused", async () => {
    const { send, wait } = setup();
    wait(5_000);
    let typed = "";
    for (const ch of "hello") { typed += ch; expect(await send({ type: "text", text: ch }, typed)).toEqual({ ok: true }); wait(80); }
    expect(await send({ type: "keys", keys: ["C-c"] }, "")).toEqual({ ok: true });
    wait(260);
    expect(await send({ type: "keys", keys: ["C-c"] }, "")).toEqual({ ok: false, why: "leave", key: "Ctrl-C" });
  });

  it("a key and Backspace (both echoed), then Ctrl-C within 1.5 s is refused", async () => {
    const { send, wait } = setup();
    wait(5_000);
    expect(await send({ type: "text", text: "x" }, "x")).toEqual({ ok: true });
    wait(150);
    expect(await send({ type: "keys", keys: ["BSpace"] }, "")).toEqual({ ok: true });
    wait(300);
    expect(await send({ type: "keys", keys: ["C-c"] }, "")).toEqual({ ok: false, why: "leave", key: "Ctrl-C" });
  });

  it("an answer streaming after Enter still lets Ctrl-C through: output well past the echo, with no keys from this viewer", async () => {
    const { clock, send, wait } = setup();
    expect(await send({ type: "text", text: "tell me a story" }, "tell me a story")).toEqual({ ok: true });
    expect(await send({ type: "keys", keys: ["Enter"] }, "")).toEqual({ ok: true });
    for (let i = 0; i < 20; i++) { wait(100); clock.output(); }   // Codex writes its answer for 2 s
    wait(100);
    expect(await send({ type: "keys", keys: ["C-c"] }, "")).toEqual({ ok: true });
  });

  it("the seed screen before the socket is attached isn't counted as writing", async () => {
    let t = 10_000;
    const clock = new OutputClock(() => t);
    clock.output();   // the seed, during attach
    t += 600; clock.opened();
    expect(clock.last()).toBeNull();
    t += 600; clock.output();
    expect(clock.last()).toBe(t);
  });
});

// CodeRabbit's fold on #5770 (37c6e3456b), each red before its fix.
describe("CodeRabbit on #5770", () => {
  it("Windows' own shells are shells, by command name (cmd.exe, powershell.exe, pwsh.exe, a path)", async () => {
    for (const fg of ["cmd.exe", "CMD.EXE", "powershell.exe", "powershell", "pwsh.exe", "C:\\Windows\\System32\\cmd.exe", "/usr/bin/zsh"]) {
      expect(await new TalkGate(probe({ fg })).admit({ type: "keys", keys: ["echo hello", "Enter"] }), fg).toEqual({ ok: false, why: "plain" });
    }
    expect(await new TalkGate(probe({ fg: "codex.exe" })).admit({ type: "text", text: "hi" })).toEqual({ ok: true });
  });

  it("a second Ctrl-C in the same frame is held back: the first may have cleared a Codex draft", async () => {
    const g = new TalkGate({ ...probe({ fg: "codex", screen: ["• Ran tests", "", "› a draft", "", "  ? for shortcuts"].join("\n") }), composer: async () => "a draft" });
    expect(await g.admit({ type: "keys", keys: ["C-c", "C-c"] })).toEqual({ ok: false, why: "leave", key: "a second Ctrl-C" });
    expect(await g.admit({ type: "text", text: "\x03\x03" })).toEqual({ ok: false, why: "leave", key: "a second Ctrl-C" });
  });

  it("a line already unknown before the frame that changes in it is unknown here too: a ! then can't start a checked line", async () => {
    let shown = "x";
    const g = new TalkGate({ ...probe({ screen: composer("❯ x") }), composer: async () => shown });
    expect(await g.admit({ type: "keys", keys: ["Up"] })).toEqual({ ok: true });   // history: this viewer's line is unknown
    // One frame: Backspace (the screen read before it still shows "x"), then "!", then Enter.
    expect(await g.admit({ type: "keys", keys: ["BSpace", "!", "Enter"] })).toEqual({ ok: false, why: "bang" });
    // Typed after an unknown line, then Enter: checked as the composer before the frame plus what was typed.
    shown = "";
    expect(await g.admit({ type: "keys", keys: ["Up"] })).toEqual({ ok: true });
    expect(await g.admit({ type: "keys", keys: ["/", "e", "x", "i", "t", "Enter"] })).toEqual({ ok: false, why: "leave", key: "/exit", clear: true });
    expect(await g.admit({ type: "keys", keys: ["Up"] })).toEqual({ ok: true });
    expect(await g.admit({ type: "text", text: "Wow! it works" })).toEqual({ ok: true }, "a ! after typed characters is mid-line");
    expect(await g.admit({ type: "keys", keys: ["Enter"] })).toEqual({ ok: true });
  });

  it("typed after an unknown line with the composer and its prompt row unreadable, ordinary words and Enter go (fail open)", async () => {
    // Neither Core's composer reader nor the screen's prompt row can be read: the composer is never taken as known empty.
    const g = new TalkGate({ ...probe({ screen: "Claude Code is drawing\n" }), composer: async () => null });
    expect(await g.admit({ type: "keys", keys: ["Up"] })).toEqual({ ok: true });   // history: this viewer's line is unknown
    expect(await g.admit({ type: "keys", keys: ["h", "e", "l", "l", "o", "Enter"] })).toEqual({ ok: true });
    expect(await g.admit({ type: "keys", keys: ["Up"] })).toEqual({ ok: true });
    expect(await g.admit({ type: "text", text: "thanks\r" })).toEqual({ ok: true });
    // A known-empty composer before the frame still catches /exit typed after it (the reconstruction stays).
    let shown: string | null = "";
    const k = new TalkGate({ ...probe({ screen: composer("❯ ") }), composer: async () => shown });
    expect(await k.admit({ type: "keys", keys: ["Up"] })).toEqual({ ok: true });
    expect(await k.admit({ type: "keys", keys: ["/", "e", "x", "i", "t", "Enter"] })).toEqual({ ok: false, why: "leave", key: "/exit", clear: true });
    shown = null;
  });

  it("after input bypassed Talk (Full terminal), a held ! line is let go and the line is read from the screen", async () => {
    const g = new TalkGate(probe({ screen: composer("❯ ") }));
    expect(await g.admit({ type: "text", text: "!" })).toEqual({ ok: false, why: "bang" });
    expect((await g.admit({ type: "text", text: "a" })).ok).toBe(false);   // held
    g.bypassed();
    expect(await g.admit({ type: "text", text: "hello" })).toEqual({ ok: true });
  });
});

describe("TalkGate: typing after an unknown line lands at the composer's cursor (CodeRabbit on #5770, second round)", () => {
  it("with the cursor read, what a frame types is checked where it lands: ls, Home, ! is !ls; /xit, Home, Right, e is /exit", async () => {
    const g = new TalkGate({ ...probe({ screen: composer("❯ ls") }), composer: async () => ({ text: "ls", at: 0 }) });
    expect(await g.admit({ type: "keys", keys: ["Home"] })).toEqual({ ok: true });   // the cursor moved: this viewer's line is unknown
    expect(await g.admit({ type: "text", text: "!\r" })).toEqual({ ok: false, why: "bang", clear: true });
    const h = new TalkGate({ ...probe({ screen: composer("❯ /xit") }), composer: async () => ({ text: "/xit", at: 1 }) });
    expect(await h.admit({ type: "keys", keys: ["Home"] })).toEqual({ ok: true });
    expect(await h.admit({ type: "keys", keys: ["Right"] })).toEqual({ ok: true });
    expect(await h.admit({ type: "text", text: "e\r" })).toEqual({ ok: false, why: "leave", key: "/exit", clear: true });
    // Ordinary words typed mid-line still go.
    const k = new TalkGate({ ...probe({ screen: composer("❯ fix tests") }), composer: async () => ({ text: "fix tests", at: 4 }) });
    expect(await k.admit({ type: "keys", keys: ["Left"] })).toEqual({ ok: true });
    expect(await k.admit({ type: "text", text: "the \r" })).toEqual({ ok: true });
  });

  it("Core's composer reader says where the cursor is in the text: the start, mid-line, the end", () => {
    const at = (x: number) => inspectComposerInput({ screen: composer("❯ /xit"), cursor: { x, y: 3, width: 80, height: 24 }, inMode: false }, "claude-code");
    expect(at(2)).toMatchObject({ state: "text", rows: ["/xit"], cursorIndex: 0 });
    expect(at(3)).toMatchObject({ state: "text", rows: ["/xit"], cursorIndex: 1 });
    expect(at(6)).toMatchObject({ state: "text", rows: ["/xit"], cursorIndex: 4, cursorAtEnd: true });
  });

  it("with the cursor unreadable, it's checked at the composer's end as before: ordinary words go, a known /exit is still caught", async () => {
    const g = new TalkGate({ ...probe({ screen: composer("❯ ls") }), composer: async () => ({ text: "ls", at: null }) });
    expect(await g.admit({ type: "keys", keys: ["Home"] })).toEqual({ ok: true });
    expect(await g.admit({ type: "text", text: "!\r" })).toEqual({ ok: true });   // never a refusal for what can't be read
    const h = new TalkGate({ ...probe({ screen: composer("❯ ") }), composer: async () => "" });
    expect(await h.admit({ type: "keys", keys: ["Up"] })).toEqual({ ok: true });
    expect(await h.admit({ type: "keys", keys: ["/", "e", "x", "i", "t", "Enter"] })).toEqual({ ok: false, why: "leave", key: "/exit", clear: true });
  });

  it("a rebuilt line is the one checked, never the composer from before the frame: /exit, Home, 'Explain ' submits 'Explain /exit'", async () => {
    const g = new TalkGate({ ...probe({ screen: composer("❯ /exit") }), composer: async () => ({ text: "/exit", at: 0 }) });
    expect(await g.admit({ type: "keys", keys: ["Home"] })).toEqual({ ok: true });
    expect(await g.admit({ type: "text", text: "Explain \r" })).toEqual({ ok: true });
    // Still refused when the rebuilt line is the command, and shell mode on the screen still is.
    const h = new TalkGate({ ...probe({ screen: composer("❯ xit") }), composer: async () => ({ text: "xit", at: 0 }) });
    expect(await h.admit({ type: "keys", keys: ["Home"] })).toEqual({ ok: true });
    expect(await h.admit({ type: "text", text: "/e\r" })).toEqual({ ok: false, why: "leave", key: "/exit", clear: true });
  });

  it("the composer's own spaces stay in the line: '/ ' then exit is '/ exit', not /exit", async () => {
    const g = new TalkGate({ ...probe({ screen: composer("❯ / ") }), composer: async () => "/ " });
    expect(await g.admit({ type: "keys", keys: ["Up"] })).toEqual({ ok: true });
    expect(await g.admit({ type: "keys", keys: ["exit", "Enter"] })).toEqual({ ok: true });
    // Leading spaces are still judged as the line's start: "  " then !ls is refused, as it was.
    const h = new TalkGate({ ...probe({ screen: composer("❯   ") }), composer: async () => ({ text: "  ", at: 2 }) });
    expect(await h.admit({ type: "keys", keys: ["Up"] })).toEqual({ ok: true });
    expect(await h.admit({ type: "keys", keys: ["!", "l", "s", "Enter"] })).toEqual({ ok: false, why: "bang" });
    expect(await h.admit({ type: "keys", keys: ["Up"] })).toEqual({ ok: true });
    expect(await h.admit({ type: "keys", keys: ["a", "Enter"] })).toEqual({ ok: true });
  });
});

describe("composerShellMode: the labels count only under the composer (CodeRabbit on #5770)", () => {
  it("a draft's own words don't switch shell mode on", () => {
    expect(composerShellMode(["● Done.", "", RULE, "❯ Explain this label:", "  ! for shell mode", RULE, "  ? for shortcuts"].join("\n"))).toBe(false);
    // A blank row inside the draft isn't the status area: under Claude Code's composer, that starts after its bottom rule (CodeRabbit on #5770).
    expect(composerShellMode(["● Done.", "", RULE, "❯ Explain this label:", "", "  ! for shell mode", RULE, "  ? for shortcuts"].join("\n"))).toBe(false);
    expect(composerShellMode(["● Done.", "", RULE, "❯ Explain:", "", "  Shell mode", "", RULE, "  ? for shortcuts"].join("\n"))).toBe(false);
    expect(composerShellMode(["• Ran tests", "", "› Explain:", `    Shell mode`, "", "  ? for shortcuts"].join("\n"))).toBe(false);
    // The harness's own labels, under the composer, still do.
    expect(composerShellMode(composer("❯ ", "  ! for shell mode"))).toBe(true);
    expect(composerShellMode(["• Ran tests", "", "› ", "", `  ? for shortcuts${" ".repeat(30)}Shell mode`].join("\n"))).toBe(true);
  });
});
