import { describe, it, expect, vi, afterEach } from "vitest";
import * as fs from "node:fs";
import { spawnSync } from "node:child_process";
import {
  TerminalSessionBroker,
  TerminalBrokerRegistry,
  screenSnapshotEscape,
  cursorPositionEscape,
  takesSize,
  FIND_LINES,
  type BrokerTmux,
  type TerminalSubscriber,
} from "../src/terminal/TerminalSessionBroker.js";

// ---- test doubles -----------------------------------------------------------

interface FakeSub extends TerminalSubscriber {
  received: string[];
  closed: { code: number; reason: string }[];
}

function makeSub(): FakeSub {
  const received: string[] = [];
  const closed: { code: number; reason: string }[] = [];
  return {
    received,
    closed,
    send: (d: string) => { received.push(d); },
    close: (code: number, reason: string) => { closed.push({ code, reason }); },
  };
}

function makeTmux(overrides: Partial<BrokerTmux> = {}): BrokerTmux {
  return {
    hasSession: async () => true,
    setWindowOption: async () => ({ ok: true }),
    resizeWindow: async () => ({ ok: true }),
    startPipePane: async () => ({ ok: true }),
    stopPipePane: async () => ({ ok: true }),
    sendKeys: async () => ({ ok: true }),
    sendText: async () => ({ ok: true }),
    capturePaneScreen: async () => null,
    getPaneCursorPosition: async () => null,
    capturePaneContent: async () => null,
    ...overrides,
  };
}

// Track brokers created so we always tear down (clears intervals + temp files).
const liveBrokers: TerminalSessionBroker[] = [];
function track(b: TerminalSessionBroker): TerminalSessionBroker {
  liveBrokers.push(b);
  return b;
}
it("a default web viewer does not pin or resize the native client's window", async () => {
  const setWindowOption = vi.fn(async () => ({ ok: true as const }));
  const resizeWindow = vi.fn(async () => ({ ok: true as const }));
  const b = track(new TerminalSessionBroker("dev@rig", makeTmux({ setWindowOption, resizeWindow })));
  await b.attach(makeSub());
  expect(setWindowOption).not.toHaveBeenCalled();
  expect(resizeWindow).not.toHaveBeenCalled();
});
afterEach(() => {
  for (const b of liveBrokers.splice(0)) b.dispose();
});

// ---- pure cursor-safe seed helpers (test #9 row-drift discriminator) --------

describe("cursor-safe seed helpers", () => {
  it("cursorPositionEscape emits a 1-based absolute cursor move", () => {
    expect(cursorPositionEscape(0, 0)).toBe("\x1b[1;1H");
    expect(cursorPositionEscape(4, 7)).toBe("\x1b[8;5H");
  });

  it("screenSnapshotEscape paints each row with an ABSOLUTE move (no row drift)", () => {
    const out = screenSnapshotEscape("alpha\nbeta\ngamma", { x: 2, y: 1, height: 24 });
    expect(out.startsWith("\x1b[0m\x1b[2J")).toBe(true);
    expect(out).toContain("\x1b[1;1Halpha");
    expect(out).toContain("\x1b[2;1Hbeta");
    expect(out).toContain("\x1b[3;1Hgamma");
    expect(out.endsWith(cursorPositionEscape(2, 1))).toBe(true);
  });

  it("keeps only the last `height` rows when rows exceed height (scroll-safe)", () => {
    const out = screenSnapshotEscape(["r1", "r2", "r3", "r4", "r5"].join("\n"), { x: 0, y: 0, height: 2 });
    expect(out).not.toContain("r1");
    expect(out).not.toContain("r3");
    expect(out).toContain("\x1b[1;1Hr4");
    expect(out).toContain("\x1b[2;1Hr5");
  });

  it("preserves dim, bold and colour across rows and resets only at paint boundaries", () => {
    const out = screenSnapshotEscape("\x1b[2msuggestion\n\x1b[1;31mwarning\nplain", null);
    expect(out).toBe("\x1b[0m\x1b[2J\x1b[1;1H\x1b[2msuggestion\x1b[2;1H\x1b[1;31mwarning\x1b[3;1Hplain\x1b[0m\x1b[H");
  });

  it.each(["\x1b[2m", "\x1b[44m"])("carries %j across a row with no SGR of its own", (sgr) => {
    expect(screenSnapshotEscape(`${sgr}first\nsecond\x1b[0m`, null))
      .toBe(`\x1b[0m\x1b[2J\x1b[1;1H${sgr}first\x1b[2;1Hsecond\x1b[0m\x1b[0m\x1b[H`);
  });

  it("replays cumulative dim, bold and colour when height cropping drops their rows", () => {
    const out = screenSnapshotEscape("\x1b[2mold\n\x1b[1;31mmiddle\n\x1b[32mvisible\nlast\x1b[0m", { x: 0, y: 1, height: 2 });
    expect(out).toBe("\x1b[0m\x1b[2J\x1b[2m\x1b[1;31m\x1b[1;1H\x1b[32mvisible\x1b[2;1Hlast\x1b[0m\x1b[0m\x1b[2;1H");
    expect(out).not.toContain("old");
    expect(out).not.toContain("middle");
  });

  it("normalizes CRLF and drops exactly one trailing newline; null cursor homes", () => {
    expect(screenSnapshotEscape("a\r\nb\r\n", null)).toBe("\x1b[0m\x1b[2J\x1b[1;1Ha\x1b[2;1Hb\x1b[0m\x1b[H");
  });

  it("with the pane's state: plain modes first, the main screen behind the alternate one, then the screen, the program's modes and the cursor", () => {
    const state = { hidden: true, alternate: { x: 0, y: 2 }, region: { top: 1, bottom: 5 }, origin: true, wrap: false, insert: true };
    const out = screenSnapshotEscape("row 1\nrow 2", { x: 3, y: 4, height: 8 }, "", { state, main: "main one\nmain two" });
    expect(out).toBe("\x1b[0m\x1b[?1049l\x1b[r\x1b[?6l\x1b[?7h\x1b[4l"
      + "\x1b[2J\x1b[1;1Hmain one\x1b[2;1Hmain two\x1b[0m\x1b[3;1H\x1b[?1049h"
      + "\x1b[2J\x1b[1;1Hrow 1\x1b[2;1Hrow 2\x1b[0m"
      + "\x1b[2;6r\x1b[?6h\x1b[?7l\x1b[4h\x1b[4;4H\x1b[?25l");
  });

  it("with the pane's state on the main screen and a whole-screen region: no region set, the cursor shown", () => {
    const state = { hidden: false, alternate: null, region: { top: 0, bottom: 7 }, origin: false, wrap: true, insert: false };
    expect(screenSnapshotEscape("a", { x: 1, y: 0, height: 8 }, "", { state }))
      .toBe("\x1b[0m\x1b[?1049l\x1b[r\x1b[?6l\x1b[?7h\x1b[4l\x1b[2J\x1b[1;1Ha\x1b[0m\x1b[1;2H\x1b[?25h");
  });
});

// ---- broker behavior --------------------------------------------------------

describe("TerminalSessionBroker", () => {
  it.each([false, true])("printable character arrays use the same safe fallback without replaying uncertain writes (native Windows=%s)", async (isNativeWindows) => {
    let uncertain = false;
    const landed: string[] = [], calls: string[][] = [];
    const tmux = makeTmux({ isNativeWindows, sendKeys: async (_name, keys) => {
      if (keys.every((key) => key === "")) return { ok: true };
      calls.push([...keys]);
      if (keys.length > 1) {
        if (uncertain) { landed.push(...keys); return { ok: false, code: "unknown", message: "timed out" }; }
        return { ok: false, code: "input_guard_refused", message: "client is read-only" };
      }
      landed.push(...keys); return { ok: true };
    } });
    const broker = track(new TerminalSessionBroker("dev@rig", tmux, { pollMs: 10 }));
    await broker.attach(makeSub());
    await broker.input({ type: "keys", keys: ["a", "b"] });
    await broker.input({ type: "keys", keys: ["Enter"] });
    expect(landed).toEqual(["a", "b", "Enter"]);
    expect(calls).toEqual([["a", "b"], ["a"], ["b"], ["Enter"]]);
    uncertain = true; calls.length = 0; landed.length = 0;
    await expect(broker.input({ type: "keys", keys: ["c", "d"] })).rejects.toMatchObject({ code: "unknown" });
    expect(calls).toEqual([["c", "d"]]);
    expect(landed).toEqual(["c", "d"]);
  });

  it("a scroll that lands at zero repaints and rejoins live output without another scroll command", async () => {
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({
      capturePaneContent: async () => "one\ntwo\nthree\n",
      capturePaneScreen: async () => "one\ntwo\nthree",
    }), { rows: 3, pollMs: 10 }));
    const where: number[] = [], sub = { ...makeSub(), scrolled: (offset: number) => { where.push(offset); } };
    await broker.attach(sub);
    await broker.scroll(sub, 5);
    expect(where.at(-1)).toBe(0);
    sub.received.length = 0;
    fs.appendFileSync(broker.pipeOutputPath!, "fresh-live-output");
    await vi.waitFor(() => expect(sub.received.join("")).toContain("fresh-live-output"), { timeout: 1000 });
  });

  it("an older fit's delayed window read cannot release a newer fit on another window", async () => {
    const windows = new Map<string, Map<string, string>>([["@1", new Map()], ["@2", new Map()]]);
    let current = "@1", delay = false;
    let release!: () => void, read!: () => void;
    const pending = new Promise<void>((resolve) => { read = resolve; });
    const wait = new Promise<void>((resolve) => { release = resolve; });
    const options = (target: string) => windows.get(target === "dev@rig" ? current : target)!;
    const tmux = makeTmux({
      readWindow: async (target, option) => {
        const id = target === "dev@rig" ? current : target;
        if (delay && target === "dev@rig") { delay = false; read(); await wait; }
        return { id, userOption: windows.get(id)?.get(option) ?? "" };
      },
      getWindowLocalOption: async (target, option) => options(target).get(option) ?? null,
      setWindowOption: async (target, option, value) => { options(target).set(option, value); return { ok: true }; },
      restoreWindowOption: async (target, option, value) => { if (value === null) options(target).delete(option); else options(target).set(option, value); return { ok: true }; },
      getPaneCursorPosition: async () => ({ x: 0, y: 0, width: 150, height: 45 }),
    });
    const broker = track(new TerminalSessionBroker("dev@rig", tmux, { pollMs: 10, livenessMs: 60_000 }));
    const a = { ...makeSub(), geometry() {}, fit() {} }, b = { ...makeSub(), geometry() {}, fit() {} };
    await broker.attach(a); await broker.attach(b);
    delay = true;
    const older = broker.fitTo(a, 40, 25, "older");
    await pending;
    current = "@2";
    expect(await broker.fitTo(b, 60, 30, "newer")).toBe(true);
    const pin = windows.get("@2")!.get("@openrig-window-size-prior");
    release();
    expect(await older).toBe(false);
    expect(broker.fitHolder()).toBe("newer");
    expect(windows.get("@2")!.get("@openrig-window-size-prior")).toBe(pin);
    expect(windows.get("@2")!.get("window-size")).toBe("manual");
  });

  it("a zero-landed scroll whose repaint fails stays out of live fanout until a repaint succeeds", async () => {
    let readable = true;
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({
      capturePaneContent: async () => "one\ntwo\nthree\n",
      capturePaneScreen: async () => readable ? "one\ntwo\nthree" : null,
    }), { rows: 3, pollMs: 10 }));
    const where: number[] = [], sub = { ...makeSub(), scrolled: (offset: number) => { where.push(offset); } };
    await broker.attach(sub);
    readable = false; await broker.scroll(sub, 5);
    expect(where).toEqual([]);
    sub.received.length = 0;
    fs.appendFileSync(broker.pipeOutputPath!, "held-live-output");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sub.received.join("")).not.toContain("held-live-output");
    readable = true; await broker.scroll(sub, 0);
    expect(where).toEqual([0]);
    fs.appendFileSync(broker.pipeOutputPath!, "next-live-output");
    await vi.waitFor(() => expect(sub.received.join("")).toContain("next-live-output"), { timeout: 1000 });
  });

  it("test 1: fans output bytes out to ALL subscribers", async () => {
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux(), { pollMs: 10 }));
    const a = makeSub();
    const b = makeSub();
    await broker.attach(a);
    await broker.attach(b);

    const path = broker.pipeOutputPath!;
    expect(path).toBeTruthy();
    fs.appendFileSync(path, "hello-world");

    await vi.waitFor(() => {
      expect(a.received.join("")).toContain("hello-world");
      expect(b.received.join("")).toContain("hello-world");
    }, { timeout: 1000 });
  });

  it("a joining viewer is seeded with the pane's state when tmux can read it: the main screen behind the alternate one, then the screen", async () => {
    const capturePaneScreen = vi.fn(async (_n: string, opts?: { alternate?: boolean }) => (opts?.alternate ? "main behind" : "on the alternate screen"));
    const state = { hidden: true, alternate: { x: 0, y: 1 }, region: { top: 0, bottom: 23 }, origin: false, wrap: true, insert: false };
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({
      capturePaneScreen, getPaneCursorPosition: async () => ({ x: 2, y: 0, width: 80, height: 24 }), getPaneScreenState: async () => state,
    }), { pollMs: 10 }));
    const a = makeSub();
    await broker.attach(a);
    const seed = a.received.join("");
    expect(seed).toContain("main behind");
    expect(seed.indexOf("main behind")).toBeLessThan(seed.indexOf("\x1b[?1049h"));
    expect(seed.indexOf("\x1b[?1049h")).toBeLessThan(seed.indexOf("on the alternate screen"));
    expect(seed.endsWith("\x1b[1;3H\x1b[?25l")).toBe(true);
  });

  it("test 2: a 2nd subscriber does NOT start a second pipe-pane", async () => {
    const startPipePane = vi.fn(async () => ({ ok: true as const }));
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({ startPipePane }), { pollMs: 10 }));
    await broker.attach(makeSub());
    await broker.attach(makeSub());
    expect(startPipePane).toHaveBeenCalledOnce();
    expect(broker.subscriberCount).toBe(2);
  });

  it("test 3: input from a subscriber forwards to tmux sendText / sendKeys", async () => {
    const sendText = vi.fn(async () => ({ ok: true as const }));
    const sendKeys = vi.fn(async () => ({ ok: true as const }));
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({ sendText, sendKeys }), { pollMs: 10 }));
    await broker.attach(makeSub());

    await broker.input({ type: "text", text: "echo hi" });
    await broker.input({ type: "keys", keys: ["Enter"] });

    expect(sendText).toHaveBeenCalledWith("dev@rig", "echo hi");
    expect(sendKeys).toHaveBeenCalledWith("dev@rig", ["Enter"]);
  });

  it("test 3a: the composer's submit presses Enter after its words, and never when the words didn't land", async () => {
    const calls: string[] = [];
    const sendKeys = vi.fn(async (_n: string, keys: string[]) => { calls.push(`keys:${keys.join(",")}`); return { ok: true as const }; });
    let refuse = false;
    const sendText = vi.fn(async (_n: string, t: string) => {
      calls.push(`text:${t}`);
      return refuse ? { ok: false as const, code: "input_guard_refused", message: "a draft is at the prompt" } : { ok: true as const };
    });
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({ sendText, sendKeys }), { pollMs: 10 }));
    await broker.attach(makeSub());
    calls.length = 0;   // only what the composer's frames send
    await broker.input({ type: "text", text: "yes, go ahead", submit: true });
    expect(calls).toEqual(["text:yes, go ahead", "keys:Enter"]);
    refuse = true; calls.length = 0;
    await expect(broker.input({ type: "text", text: "and this", submit: true })).rejects.toMatchObject({ code: "input_guard_refused" });
    expect(calls).toEqual(["text:and this"]);   // no Enter on its own: it would submit whatever else sits at the prompt
    refuse = false; calls.length = 0;
    await broker.input({ type: "text", text: "no submit" });
    expect(calls).toEqual(["text:no submit"]);
  });

  it("test 3a2: the composer's words never answer a menu on the screen, whatever the agent's state reads", async () => {
    const native = JSON.parse(fs.readFileSync(new URL("./fixtures/claude-question-picker-2.1.289.json", import.meta.url), "utf8")) as Record<string, string>;
    const calls: string[] = [];
    let screen: string | null = native.picker100!;
    const sendKeys = vi.fn(async (_n: string, keys: string[]) => { calls.push(`keys:${keys.join(",")}`); return { ok: true as const }; });
    const sendText = vi.fn(async (_n: string, t: string) => { calls.push(`text:${t}`); return { ok: true as const }; });
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({ sendText, sendKeys, capturePaneScreen: async () => screen }), { pollMs: 10 }));
    await broker.attach(makeSub());
    calls.length = 0;
    await expect(broker.input({ type: "text", text: "these words should be held back", submit: true })).rejects.toMatchObject({ code: "choice_waiting" });
    expect(calls).toEqual([]);   // neither the words nor Enter: Enter would pick the highlighted option
    await broker.input({ type: "keys", keys: ["1"] });   // a key the person presses still goes: that's how a menu is answered
    expect(calls).toEqual(["keys:1"]);
    screen = native.dismissed100!; calls.length = 0;
    await broker.input({ type: "text", text: "now it can go", submit: true });
    expect(calls).toEqual(["text:now it can go", "keys:Enter"]);
    // A phone-sized pane (36x13): Claude Code draws the menu as a scrolling list with a short footer, under its status rule.
    screen = ["────────────────────────────────────", "  Ask · Tree", "", "  Oak or elm?", "  ❯ 1. Oak", "       Choose oak.", "  ↓ 2. Elm",
      "       Choose elm.", "  +1 more option", "  enter to select · esc to cancel", "────────────── advisor-lead@kernel ─"].join("\n");
    calls.length = 0;
    await expect(broker.input({ type: "text", text: "held back at a phone's size", submit: true })).rejects.toMatchObject({ code: "choice_waiting" });
    expect(calls).toEqual([]);
    // A numbered list in a reply isn't a menu: no pointer on it, an empty prompt below.
    screen = ["● Three options:", "  1. Oak", "  2. Elm", "  3. Ash", "", "────────────────────", "❯ ", "────────────────────"].join("\n");
    calls.length = 0;
    await broker.input({ type: "text", text: "the second", submit: true });
    expect(calls).toEqual(["text:the second", "keys:Enter"]);
    screen = null; calls.length = 0;   // a screen that can't be read doesn't hold the words back
    await broker.input({ type: "text", text: "unread screen", submit: true });
    expect(calls).toEqual(["text:unread screen", "keys:Enter"]);
  });

  it("test 3a3: the composer's words don't join text already in the input box, and Enter goes only for the words as sent", async () => {
    const rule = "─".repeat(40);
    const box = (input: string) => ["● The earlier turn was interrupted.", rule, `❯ ${input}`, rule, "  ? for shortcuts"].join("\n");
    const calls: string[] = [];
    let screens: Array<string | null> = [];
    let shown: string | null = null;
    const capturePaneScreen = async () => (screens.length ? screens.shift()! : shown);
    const sendKeys = vi.fn(async (_n: string, keys: string[]) => { calls.push(`keys:${keys.join(",")}`); return { ok: true as const }; });
    const sendText = vi.fn(async (_n: string, t: string) => { calls.push(`text:${t}`); return { ok: true as const }; });
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({ sendText, sendKeys, capturePaneScreen }), { pollMs: 10 }));
    await broker.attach(makeSub());
    // A prompt Claude Code put back after an interrupt is in the box: the words don't go at all.
    calls.length = 0; shown = box("Please use your AskUserQuestion tool now");
    await expect(broker.input({ type: "text", text: "Reply with just the three words", submit: true })).rejects.toMatchObject({ code: "draft_waiting" });
    expect(calls).toEqual([]);
    // It arrives while the words are pasted: the box settles on the two together, and Enter isn't pressed.
    calls.length = 0; screens = [box("")]; shown = box("Reply with just the three worPlease use your AskUserQuestion tool nowds");
    await expect(broker.input({ type: "text", text: "Reply with just the three words", submit: true })).rejects.toMatchObject({ code: "words_changed" });
    expect(calls).toEqual(["text:Reply with just the three words"]);
    // The words alone, drawn a read later: Enter goes.
    calls.length = 0; screens = [box(""), box(""), box("Reply with just")]; shown = box("Reply with just the three words");
    await broker.input({ type: "text", text: "Reply with just the three words", submit: true });
    expect(calls).toEqual(["text:Reply with just the three words", "keys:Enter"]);
    // A long paste Claude shows as its label: Enter goes.
    calls.length = 0; screens = [box("")]; shown = box("[Pasted text #2 +3 lines]");
    await broker.input({ type: "text", text: "a\nb\nc\nd", submit: true });
    expect(calls).toEqual(["text:a\nb\nc\nd", "keys:Enter"]);
    // A plain shell has no input box to read: as before.
    calls.length = 0; screens = []; shown = "lead@box:~$ ";
    await broker.input({ type: "text", text: "ls", submit: true });
    expect(calls).toEqual(["text:ls", "keys:Enter"]);
  });

  it("typed characters that wait behind a write go together, in order, and a refused batch goes again key by key", async () => {
    const calls: string[] = [];
    let slow = true, refuseLists = false;
    const sendKeys = vi.fn(async (_n: string, keys: string[]) => {
      if (slow) await new Promise((r) => setTimeout(r, 40));
      if (refuseLists && keys.length > 1) return { ok: false as const, code: "input_refused", message: "client is read-only" };
      calls.push(`keys:${keys.join(",")}`); return { ok: true as const };
    });
    const sendText = vi.fn(async (_n: string, t: string) => { calls.push(`text:${t}`); return { ok: true as const }; });
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({ sendText, sendKeys }), { pollMs: 10 }));
    await broker.attach(makeSub());
    calls.length = 0;
    // a b c d arrive before the first write starts, so they go together; the text keeps its place; "e" after it goes on its own; Enter is
    // never batched. Then keys typed while a write is in flight wait and go together.
    await Promise.all([
      broker.input({ type: "keys", keys: ["a"] }), broker.input({ type: "keys", keys: ["b"] }), broker.input({ type: "keys", keys: ["c"] }),
      broker.input({ type: "keys", keys: ["d"] }), broker.input({ type: "text", text: "X" }), broker.input({ type: "keys", keys: ["e"] }),
      broker.input({ type: "keys", keys: ["Enter"] }),
    ]);
    expect(calls).toEqual(["keys:a,b,c,d", "text:X", "keys:e", "keys:Enter"]);
    calls.length = 0;
    const first = broker.input({ type: "keys", keys: ["f"] });
    await new Promise((r) => setTimeout(r, 10));   // "f" is being written
    await Promise.all([first, ...["g", "h", "i"].map((k) => broker.input({ type: "keys", keys: [k] }))]);
    expect(calls).toEqual(["keys:f", "keys:g,h,i"]);
    // A read-only client refuses a list: each key goes again on its own (where the adapter has its lone-key fallback).
    calls.length = 0; refuseLists = true;
    await Promise.all(["p", "q", "r"].map((k) => broker.input({ type: "keys", keys: [k] })));
    expect(calls).toEqual(["keys:p", "keys:q", "keys:r"]);
    slow = false;
  });

  it("review C1/C2: Claude's suggestion isn't a draft, and words go with a picture the composer put at the prompt", async () => {
    const rule = "─".repeat(40);
    const box = (input: string) => ["● ok", rule, `❯ ${input}`, rule, "  ? for shortcuts"].join("\n");
    const calls: string[] = [];
    let screens: string[] = [];
    let shown = "";
    const capturePaneScreen = async () => (screens.length ? screens.shift()! : shown);
    const sendKeys = vi.fn(async (_n: string, keys: string[]) => { calls.push(`keys:${keys.join(",")}`); return { ok: true as const }; });
    const sendText = vi.fn(async (_n: string, t: string) => { calls.push(`text:${t}`); return { ok: true as const }; });
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({ sendText, sendKeys, capturePaneScreen }), { pollMs: 10 }));
    await broker.attach(makeSub());
    // A styled capture: Claude draws its post-turn suggestion faint (SGR 2). Nobody typed it.
    calls.length = 0; screens = [box("\x1b[2m/compact\x1b[22m")]; shown = box("go on");
    await broker.input({ type: "text", text: "go on", submit: true });
    expect(calls).toEqual(["text:go on", "keys:Enter"]);
    // The real fresh-session frame (unstyled): "Try ..." is Claude's suggestion, after a non-breaking space.
    const fresh = fs.readFileSync(new URL("./fixtures/input-box/claude-code-2.1.296/idle-fresh-suggestion.txt", import.meta.url), "utf8");
    calls.length = 0; screens = [fresh]; shown = fresh.replace(/❯\u00a0Try "[^"]*"/, "❯ hello there");
    await broker.input({ type: "text", text: "hello there", submit: true });
    expect(calls).toEqual(["text:hello there", "keys:Enter"]);
    // The same word typed in an unstyled frame can't be told from a draft: it's held back.
    calls.length = 0; screens = []; shown = box("/compact");
    await expect(broker.input({ type: "text", text: "go on", submit: true })).rejects.toMatchObject({ code: "draft_waiting" });
    expect(calls).toEqual([]);
    // A picture the composer delivered: Claude's "[Image #1]", or the picture's path. The words go with it.
    for (const pic of ["[Image #1] ", "/home/a/.openrig/uploads/x/pasted-1.png "]) {
      calls.length = 0; screens = [box(pic)]; shown = box(`${pic}what is in this picture?`);
      await broker.input({ type: "text", text: "what is in this picture?", submit: true });
      expect(calls).toEqual(["text:what is in this picture?", "keys:Enter"]);
    }
    // Other text beside a picture is still a draft.
    calls.length = 0; screens = []; shown = box("[Image #1] half a thought");
    await expect(broker.input({ type: "text", text: "more", submit: true })).rejects.toMatchObject({ code: "draft_waiting" });
  });

  it("a picture sent without words gets the same checks as words: no Enter at a menu or beside a draft, and nothing pasted", async () => {
    const native = JSON.parse(fs.readFileSync(new URL("./fixtures/claude-question-picker-2.1.289.json", import.meta.url), "utf8")) as Record<string, string>;
    const rule = "─".repeat(40);
    const box = (input: string) => ["● Done.", rule, `❯ ${input}`, rule, "  ? for shortcuts"].join("\n");
    const calls: string[] = [];
    let shown: string | null = native.picker100!;
    const sendKeys = vi.fn(async (_n: string, keys: string[]) => { calls.push(`keys:${keys.join(",")}`); return { ok: true as const }; });
    const sendText = vi.fn(async (_n: string, t: string) => { calls.push(`text:${t}`); return { ok: true as const }; });
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({ sendText, sendKeys, capturePaneScreen: async () => shown }), { pollMs: 10 }));
    await broker.attach(makeSub());
    // A menu came up after the page read the roster: the picture's Send doesn't pick its highlighted option.
    calls.length = 0;
    await expect(broker.input({ type: "text", text: "", submit: true })).rejects.toMatchObject({ code: "choice_waiting" });
    expect(calls).toEqual([]);
    await broker.input({ type: "keys", keys: ["Enter"] });   // a person's own Enter key still answers the menu
    expect(calls).toEqual(["keys:Enter"]);
    // Only the picture at the prompt: one Enter, and no paste of empty words.
    for (const pic of ["[Image #1] ", "/home/a/.openrig/uploads/x/pasted-1.png "]) {
      shown = box(pic); calls.length = 0;
      await broker.input({ type: "text", text: "", submit: true });
      expect(calls).toEqual(["keys:Enter"]);
    }
    // Other text beside the picture: it isn't sent with it.
    shown = box("[Image #1] half a thought"); calls.length = 0;
    await expect(broker.input({ type: "text", text: "", submit: true })).rejects.toMatchObject({ code: "draft_waiting" });
    expect(calls).toEqual([]);
  });

  it("a picture that reached the prompt after Send was pressed isn't sent with it: the Send says how many pictures it covers", async () => {
    const rule = "─".repeat(40);
    const box = (input: string) => ["● Done.", rule, `❯ ${input}`, rule, "  ? for shortcuts"].join("\n");
    const calls: string[] = [];
    let shown = box("[Image #1] [Image #2] ");
    const sendKeys = vi.fn(async (_n: string, keys: string[]) => { calls.push(`keys:${keys.join(",")}`); return { ok: true as const }; });
    const sendText = vi.fn(async (_n: string, t: string) => { calls.push(`text:${t}`); return { ok: true as const }; });
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({ sendText, sendKeys, capturePaneScreen: async () => shown }), { pollMs: 10 }));
    await broker.attach(makeSub());
    calls.length = 0;
    await expect(broker.input({ type: "text", text: "", submit: true, pictures: 1 })).rejects.toMatchObject({ code: "draft_waiting" });
    expect(calls).toEqual([]);
    await broker.input({ type: "text", text: "", submit: true, pictures: 2 });
    expect(calls).toEqual(["keys:Enter"]);
    shown = box("/home/a/up/one.png/home/a/up/two.png"); calls.length = 0;
    await expect(broker.input({ type: "text", text: "and these", submit: true, pictures: 1 })).rejects.toMatchObject({ code: "draft_waiting" });
    expect(calls).toEqual([]);
  });

  it("a menu that comes up while the words are pasted: no Enter, and the words are reported at the prompt", async () => {
    const native = JSON.parse(fs.readFileSync(new URL("./fixtures/claude-question-picker-2.1.289.json", import.meta.url), "utf8")) as Record<string, string>;
    const rule = "─".repeat(40);
    const box = (input: string) => ["● Done.", rule, `❯ ${input}`, rule, "  ? for shortcuts"].join("\n");
    const calls: string[] = [];
    let screens: string[] = [];
    const capturePaneScreen = async () => screens.shift() ?? native.picker100!;
    const sendKeys = vi.fn(async (_n: string, keys: string[]) => { calls.push(`keys:${keys.join(",")}`); return { ok: true as const }; });
    const sendText = vi.fn(async (_n: string, t: string) => { calls.push(`text:${t}`); return { ok: true as const }; });
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({ sendText, sendKeys, capturePaneScreen }), { pollMs: 10 }));
    await broker.attach(makeSub());
    calls.length = 0; screens = [box("")];   // an empty prompt when the Send arrives; the menu on every read after the paste
    await expect(broker.input({ type: "text", text: "go on", submit: true })).rejects.toMatchObject({ code: "choice_waiting", inputIssued: true });
    expect(calls).toEqual(["text:go on"]);
    // A plain shell (no input box, no menu) still gets its Enter.
    calls.length = 0; screens = ["$ ", "$ go on", "$ go on"];
    await broker.input({ type: "text", text: "go on", submit: true });
    expect(calls).toEqual(["text:go on", "keys:Enter"]);
  });

  it("the terminal closing while the words are pasted: no Enter after it, and the words are reported at the prompt", async () => {
    const rule = "─".repeat(40);
    const box = (input: string) => ["● Done.", rule, `❯ ${input}`, rule, "  ? for shortcuts"].join("\n");
    const calls: string[] = [];
    let reads = 0, hold!: () => void;
    const held = new Promise<void>((r) => { hold = r; });
    let reached!: () => void;
    const atStagedRead = new Promise<void>((r) => { reached = r; });
    const capturePaneScreen = async () => {
      reads += 1;
      if (reads === 2) { reached(); await held; }   // the first read after the paste waits
      return reads === 1 ? box("") : box("go on");
    };
    const sendKeys = vi.fn(async (_n: string, keys: string[]) => { calls.push(`keys:${keys.join(",")}`); return { ok: true as const }; });
    const sendText = vi.fn(async (_n: string, t: string) => { calls.push(`text:${t}`); return { ok: true as const }; });
    const broker = new TerminalSessionBroker("dev@rig", makeTmux({ sendText, sendKeys, capturePaneScreen }), { pollMs: 10 });
    await broker.attach(makeSub());
    calls.length = 0; reads = 0;
    const sending = broker.input({ type: "text", text: "go on", submit: true });
    await atStagedRead;
    const disposing = broker.dispose();
    hold();
    await expect(sending).rejects.toMatchObject({ code: "terminal_closed", inputIssued: true });
    await disposing;
    expect(calls).toEqual(["text:go on"]);
  });

  it("an Enter that fails after the words were pasted is reported with the words at the prompt", async () => {
    const sendKeys = vi.fn(async () => ({ ok: false as const, code: "unknown", message: "tmux timed out" }));
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({ sendKeys }), { pollMs: 10 }));
    await broker.attach(makeSub());
    await expect(broker.input({ type: "text", text: "go on", submit: true })).rejects.toMatchObject({ code: "unknown", inputIssued: true });
  });

  it("a sizing setting that can't be read keeps the one last read and says so once; the liveness tick doesn't reject", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let reads = 0;
    const sizing = (): "lease" | "latest" => { reads += 1; if (reads > 1) throw new Error("the settings file isn't valid"); return "latest"; };
    try {
      const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({ listSizingClients: async () => [] }), { pollMs: 10, livenessMs: 15, sizing }));
      await broker.attach(makeSub());
      await vi.waitFor(() => { expect(reads).toBeGreaterThan(4); }, { timeout: 2000 });
      await new Promise((r) => setTimeout(r, 30));
      expect(unhandled).toEqual([]);
      expect(warn.mock.calls.filter(([m]) => String(m).includes("sizing setting couldn't be read"))).toHaveLength(1);
      expect((broker as unknown as { sizingMode(): string }).sizingMode()).toBe("latest");
    } finally { process.off("unhandledRejection", onUnhandled); warn.mockRestore(); }
  });

  it("review S2: a batch is replayed key by key only when it was refused before typing, and a refused key doesn't stop the rest", async () => {
    const landed: string[] = [];
    let mode: "timeout" | "refuse" = "timeout";
    const sendKeys = vi.fn(async (_n: string, keys: string[]) => {
      await new Promise((r) => setTimeout(r, 15));
      if (mode === "timeout" && keys.length > 1) { landed.push(...keys); return { ok: false as const, code: "unknown", message: "tmux timed out" }; }
      if (mode === "refuse" && (keys.length > 1 || keys[0] === "a")) return { ok: false as const, code: "input_guard_refused", message: "refused" };
      landed.push(...keys); return { ok: true as const };
    });
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({ sendKeys }), { pollMs: 10 }));
    await broker.attach(makeSub());
    landed.length = 0;   // only the keys below (attaching nudges a redraw)
    // A timeout may have typed them: no replay, so nothing arrives twice; the failure is reported.
    const typed = ["x", "y"].map((k) => broker.input({ type: "keys", keys: [k] }));
    expect((await Promise.allSettled(typed)).map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(landed).toEqual(["x", "y"]);
    // Refused before typing: each key again on its own, and the refused one doesn't stop the others.
    landed.length = 0; mode = "refuse";
    await Promise.allSettled(["a", "b", "c"].map((k) => broker.input({ type: "keys", keys: [k] })));
    expect(landed).toEqual(["b", "c"]);
  });

  it("review S1: a pane left in copy mode is taken out of it before typed keys", async () => {
    const calls: string[] = [];
    const sendKeys = vi.fn(async (_n: string, keys: string[]) => { calls.push(`keys:${keys.join(",")}`); return { ok: true as const }; });
    const cancelPaneMode = vi.fn(async () => { calls.push("leave-mode"); return { ok: true as const }; });
    let inMode = true;
    const getPaneCursorPosition = async () => ({ x: 0, y: 0, width: 80, height: 24, ...(inMode ? { inMode: true } : {}) });
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({ sendKeys, cancelPaneMode, getPaneCursorPosition }), { pollMs: 10, livenessMs: 20 }));
    await broker.attach({ send: () => {}, close: () => {}, geometry: () => {} });
    calls.length = 0;   // only the keys below (attaching nudges a redraw)
    await new Promise((r) => setTimeout(r, 80));   // a size read sees the mode
    inMode = false;
    await broker.input({ type: "keys", keys: ["q"] });
    await broker.input({ type: "keys", keys: ["Enter"] });
    expect(calls.slice(0, 3)).toEqual(["leave-mode", "keys:q", "keys:Enter"]);
  });

  it("review C3: a native client takes the fit only by gaining focus or typing, never by losing focus or merely attaching", () => {
    const seen = { at: 1000, focused: new Set(["desk"]), present: new Set(["desk", "tile"]) };
    const c = (o: Partial<Parameters<typeof takesSize>[0]>) => ({ name: "tile", focused: false, activity: 990, created: 900, focusEvents: true, ...o });
    expect(takesSize(c({ focused: false, activity: 1005 }), seen)).toBe(false);                 // loses focus (focus-out bumps activity)
    expect(takesSize(c({ focused: true, activity: 1001 }), seen)).toBe(true);                   // gains focus after the fit
    expect(takesSize(c({ name: "desk", focused: true, activity: 990 }), seen)).toBe(false);     // focused since before the fit, untouched
    expect(takesSize(c({ name: "desk", focused: true, activity: 1003 }), seen)).toBe(true);     // focused since before, and typed
    expect(takesSize(c({ name: "new", focused: true, created: 1004, activity: 1004 }), seen)).toBe(false);   // attached after the fit
    expect(takesSize(c({ name: "new", focused: true, created: 1004, activity: 1007 }), seen)).toBe(true);    // ... then typed
    expect(takesSize(c({ focusEvents: false, focused: false, activity: 1002 }), seen)).toBe(true);           // focus-events off: typing
    expect(takesSize(c({ focusEvents: false, focused: false, activity: 999 }), seen)).toBe(false);
  });

  it("output reaches viewers as tmux writes it, not on the next poll", async () => {
    let file = "";
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({ startPipePane: async (_n, f) => { file = f; fs.writeFileSync(f, ""); return { ok: true as const }; } }),
      { pollMs: 3_600_000 }));   // a poll that never comes in this test: only the file's change notice can deliver
    const got: string[] = [];
    await broker.attach({ send: (d: string) => { got.push(d); }, close: () => {} });
    got.length = 0;
    // One turn of the loop first: on macOS a write in the same turn the watcher was armed in isn't reported (the product loses at most
    // one poll there); the point here is what happens to later writes.
    await new Promise((r) => setImmediate(r));
    fs.appendFileSync(file, "typed x");
    const t0 = Date.now();
    while (!got.join("").includes("typed x") && Date.now() - t0 < 2000) await new Promise((r) => setTimeout(r, 5));
    expect(got.join("")).toContain("typed x");
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it("test 3b: serializes rapid input before calling tmux (ordering preserved)", async () => {
    const order: string[] = [];
    const sendText = vi.fn(async (_n: string, t: string) => {
      await new Promise((r) => setTimeout(r, t === "e" ? 20 : 0));
      order.push(t);
      return { ok: true as const };
    });
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({ sendText }), { pollMs: 10 }));
    await broker.attach(makeSub());

    void broker.input({ type: "text", text: "e" });
    void broker.input({ type: "text", text: "c" });
    void broker.input({ type: "text", text: "h" });
    await broker.input({ type: "text", text: "o" });

    expect(order.join("")).toBe("echo");
  });

  // On native Windows a failed text can leave keys in the console, and an Enter queued behind it could run them in the
  // pane's shell. Elsewhere the queue keeps going, as before.
  it.each([true, false])("keys queued behind a failed text, native Windows %s", async (isNativeWindows) => {
    const sent: string[] = [];
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({
      isNativeWindows,
      sendText: async () => ({ ok: false, code: "unknown", message: "reader exited", inputIssued: true }),
      sendKeys: async (_name, keys) => { sent.push(...keys); return { ok: true }; },
    })));
    const writes = await Promise.allSettled([
      broker.input({ type: "text", text: "unfinished" }),
      broker.input({ type: "keys", keys: ["Enter"] }),
      broker.input({ type: "keys", keys: ["C-m"] }),
    ]);
    await broker.input({ type: "keys", keys: ["C-u"] });
    expect(sent).toEqual(isNativeWindows ? ["C-u"] : ["Enter", "C-m", "C-u"]);
    expect(writes.map((write) => write.status)).toEqual(isNativeWindows
      ? ["rejected", "rejected", "rejected"] : ["rejected", "fulfilled", "fulfilled"]);
  });

  // Only a text can be left part-typed: a key that fails cancels nothing behind it.
  it("on native Windows, input queued behind a failed key still goes", async () => {
    const sent: string[] = [];
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({
      isNativeWindows: true,
      sendKeys: async (_name, keys) => {
        if (keys[0] === "Enter") return { ok: false, code: "unknown", message: "key lost" };
        sent.push(...keys);
        return { ok: true };
      },
    })));
    const writes = await Promise.allSettled([
      broker.input({ type: "keys", keys: ["Enter"] }),
      broker.input({ type: "keys", keys: ["C-u"] }),
    ]);
    expect(writes.map((write) => write.status)).toEqual(["rejected", "fulfilled"]);
    expect(sent).toEqual(["C-u"]);
  });

  // The terminal route hands each frame buffered before attach the count from when it arrived.
  it("cancels input whose count was taken before a failed Windows text", async () => {
    const sent: string[] = [];
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({
      isNativeWindows: true,
      sendText: async () => ({ ok: false, code: "unknown", message: "reader exited", inputIssued: true }),
      sendKeys: async (_name, keys) => { sent.push(...keys); return { ok: true }; },
    })));
    const before = broker.inputGeneration;
    await expect(broker.input({ type: "text", text: "unfinished" }, undefined, before)).rejects.toMatchObject({ cancelQueued: true, inputIssued: true });
    await expect(broker.input({ type: "keys", keys: ["Enter"] }, undefined, before)).rejects.toMatchObject({ code: "terminal_input_cancelled" });
    await broker.input({ type: "keys", keys: ["C-u"] });
    expect(sent).toEqual(["C-u"]);
  });

  it("drops input queued behind an in-flight write after final teardown", async () => {
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstStartedGate = new Promise<void>((resolve) => { firstStarted = resolve; });
    const seen: string[] = [];
    const sendText = vi.fn(async (_n: string, text: string) => {
      seen.push(text);
      if (text === "first") {
        firstStarted();
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
      }
      return { ok: true as const };
    });
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({ sendText })));
    await broker.attach(makeSub());

    const first = broker.input({ type: "text", text: "first" });
    await firstStartedGate;
    const second = broker.input({ type: "text", text: "second" });
    broker.dispose();
    releaseFirst();
    await Promise.all([first, second]);

    expect(seen).toEqual(["first"]);
  });

  it("test 4: disconnecting one subscriber keeps the broker alive for the rest", async () => {
    const stopPipePane = vi.fn(async () => ({ ok: true as const }));
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({ stopPipePane }), { pollMs: 10 }));
    const a = makeSub();
    const b = makeSub();
    await broker.attach(a);
    await broker.attach(b);

    broker.detach(a);
    expect(broker.subscriberCount).toBe(1);
    expect(stopPipePane).not.toHaveBeenCalled();

    fs.appendFileSync(broker.pipeOutputPath!, "still-live");
    await vi.waitFor(() => {
      expect(b.received.join("")).toContain("still-live");
    }, { timeout: 1000 });
    expect(a.received.join("")).not.toContain("still-live");
  });

  it("test 5: the FINAL disconnect stops pipe-pane and deletes the temp file", async () => {
    const stopPipePane = vi.fn(async () => ({ ok: true as const }));
    const broker = new TerminalSessionBroker("dev@rig", makeTmux({ stopPipePane }), { pollMs: 10 });
    const a = makeSub();
    await broker.attach(a);
    const path = broker.pipeOutputPath!;
    expect(fs.existsSync(path)).toBe(true);

    broker.detach(a);
    await vi.waitFor(() => {
      expect(stopPipePane).toHaveBeenCalledWith("dev@rig");
      expect(fs.existsSync(path)).toBe(false);
    }, { timeout: 1000 });
    expect(broker.subscriberCount).toBe(0);
  });

  it("test 6: session death closes ALL subscribers honestly (1001), no silent stale-live", async () => {
    let alive = true;
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({ hasSession: async () => alive }), {
      pollMs: 10,
      livenessMs: 20,
    }));
    const a = makeSub();
    const b = makeSub();
    await broker.attach(a);
    await broker.attach(b);

    alive = false;
    await vi.waitFor(() => {
      expect(a.closed[0]?.code).toBe(1001);
      expect(b.closed[0]?.code).toBe(1001);
    }, { timeout: 1000 });
    expect(a.closed[0]?.reason).toContain("terminated");
  });

  it("test 7 (broker side): input has no resize path — a resize never reaches tmux.resizeWindow via input", async () => {
    const resizeWindow = vi.fn(async () => ({ ok: true as const }));
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({ resizeWindow }), { pollMs: 10 }));
    await broker.attach(makeSub());
    resizeWindow.mockClear(); // ignore the one canonical-geometry resize at open
    // The broker input API only accepts keys/text; there is no client-driven resize.
    await broker.input({ type: "text", text: "x" });
    expect(resizeWindow).not.toHaveBeenCalled();
  });

  it("test 7b: explicitly requested fixed geometry is set ONCE at open (window-size manual + 120xN, NOT aggressive-resize)", async () => {
    const setWindowOption = vi.fn(async () => ({ ok: true as const }));
    const resizeWindow = vi.fn(async () => ({ ok: true as const }));
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({ setWindowOption, resizeWindow, readWindow: async () => ({ id: "@2", userOption: "" }), getWindowLocalOption: async () => null }), {
      fixedGeometry: true, pollMs: 10,
      cols: 120,
      rows: 40,
    }));
    await broker.attach(makeSub());
    await broker.attach(makeSub());

    expect(resizeWindow).toHaveBeenCalledOnce();
    expect(resizeWindow).toHaveBeenCalledWith("@2", 120, 40);
    expect(setWindowOption).toHaveBeenCalledWith("@2", "window-size", "manual");
    // aggressive-resize fights fixed geometry (shrinks to smallest client) — must NOT be set.
    expect(setWindowOption).not.toHaveBeenCalledWith("dev@rig", "aggressive-resize", expect.anything());
  });

  it("test 8: seeds on FIRST attach with NO resize message, as the first bytes the subscriber sees", async () => {
    const tmux = makeTmux({
      capturePaneScreen: async () => "line one\nline two",
      getPaneCursorPosition: async () => ({ x: 3, y: 1, width: 120, height: 40 }),
    });
    const broker = track(new TerminalSessionBroker("dev@rig", tmux, { pollMs: 10 }));
    const a = makeSub();
    await broker.attach(a);

    expect(a.received[0]).toBe(screenSnapshotEscape("line one\nline two", { x: 3, y: 1, height: 40 }));
    expect(a.received[0]!.startsWith("\x1b[0m\x1b[2J")).toBe(true);
  });

  it("test 8b: EACH subscriber gets its own seed (2nd subscriber seeded too, no shared pipe)", async () => {
    const tmux = makeTmux({ capturePaneScreen: async () => "screen" });
    const broker = track(new TerminalSessionBroker("dev@rig", tmux, { pollMs: 10 }));
    const a = makeSub();
    const b = makeSub();
    await broker.attach(a);
    await broker.attach(b);
    expect(a.received[0]).toContain("screen");
    expect(b.received[0]).toContain("screen");
  });

  it("test 9: the seed uses the VISIBLE-screen capture + cursor (absolute paint), never scrollback", async () => {
    const capturePaneScreen = vi.fn(async () => "r1\nr2\nr3");
    const getPaneCursorPosition = vi.fn(async () => ({ x: 1, y: 2, width: 80, height: 24 }));
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({ capturePaneScreen, getPaneCursorPosition }), {
      pollMs: 10,
    }));
    const a = makeSub();
    await broker.attach(a);

    expect(capturePaneScreen).toHaveBeenCalledWith("dev@rig", { escapeSequences: true });
    const seed = a.received[0]!;
    expect(seed).toContain("\x1b[1;1Hr1");
    expect(seed).toContain("\x1b[3;1Hr3");
    expect(seed.endsWith(cursorPositionEscape(1, 2))).toBe(true);
  });

  it("test 11: a pipe-pane failure leaks no temp file, closes the subscriber, and evicts the broker", async () => {
    let evicted: string | null = null;
    const broker = new TerminalSessionBroker("dev@rig", makeTmux({
      startPipePane: async () => ({ ok: false, code: "session_not_found", message: "gone" }),
    }), { pollMs: 10, onEmpty: (n) => { evicted = n; } });
    const a = makeSub();
    await broker.attach(a);

    const path = broker.pipeOutputPath;
    expect(a.closed[0]?.code).toBe(1011);
    expect(evicted).toBe("dev@rig");
    expect(broker.subscriberCount).toBe(0);
    if (path) expect(fs.existsSync(path)).toBe(false);
  });

  it("test 11b: a dead session at open closes the subscriber (1008, honest) and never starts a pipe", async () => {
    const startPipePane = vi.fn(async () => ({ ok: true as const }));
    const broker = new TerminalSessionBroker("dev@rig", makeTmux({ hasSession: async () => false, startPipePane }), {
      pollMs: 10,
    });
    const a = makeSub();
    await broker.attach(a);
    // 1008 (policy / session genuinely absent) mirrors the pre-broker route, distinct
    // from 1011 (server-side pipe failure) below.
    expect(a.closed[0]?.code).toBe(1008);
    expect(a.closed[0]?.reason).toContain("session not found");
    expect(startPipePane).not.toHaveBeenCalled();
  });
});

// ---- registry: create-if-absent + eviction ---------------------------------

describe("TerminalBrokerRegistry", () => {
  it.each(["probe", "pipe"])("evicts a rejected %s attach, cleans resources, and permits retry", async (stage) => {
    let fail = true;
    let outputPath: string | null = null;
    const fault = new Error("attach unavailable");
    const reg = new TerminalBrokerRegistry(makeTmux({
      hasSession: async (name) => {
        if (name === "failed@rig" && fail && stage === "probe") throw fault;
        return true;
      },
      startPipePane: async (name, file) => {
        if (name === "failed@rig") {
          outputPath = file;
          if (fail && stage === "pipe") throw fault;
        }
        return { ok: true };
      },
    }));
    const healthy = track(await reg.attach("healthy@rig", makeSub()));
    const first = reg.attach("failed@rig", makeSub());
    const failed = track(reg.get("failed@rig")!);
    const attempts = await Promise.allSettled([first, reg.attach("failed@rig", makeSub())]);
    expect(attempts).toEqual([
      { status: "rejected", reason: fault },
      { status: "rejected", reason: fault },
    ]);
    expect(failed.subscriberCount).toBe(0);
    expect(failed.pipeOutputPath).toBeNull();
    if (stage === "pipe") {
      expect(outputPath).toBeTruthy();
      expect(fs.existsSync(outputPath!)).toBe(false);
    }
    expect(reg.get("failed@rig")).toBeUndefined();
    expect(reg.size).toBe(1);
    expect(reg.get("healthy@rig")).toBe(healthy);
    expect(healthy.subscriberCount).toBe(1);

    fail = false;
    const recovered = track(await reg.attach("failed@rig", makeSub()));
    expect(recovered).not.toBe(failed);
    expect(recovered.subscriberCount).toBe(1);
    expect(reg.size).toBe(2);
  });

  it("create-if-absent: two subscribers on one session share ONE broker / ONE pipe", async () => {
    const startPipePane = vi.fn(async () => ({ ok: true as const }));
    const reg = new TerminalBrokerRegistry(makeTmux({ startPipePane }), { pollMs: 10 });
    const b1 = await reg.attach("dev@rig", makeSub());
    const b2 = await reg.attach("dev@rig", makeSub());
    expect(b1).toBe(b2);
    expect(reg.size).toBe(1);
    expect(startPipePane).toHaveBeenCalledOnce();
    b1.dispose();
  });

  it("distinct sessions get distinct brokers", async () => {
    const reg = new TerminalBrokerRegistry(makeTmux(), { pollMs: 10 });
    const b1 = await reg.attach("a@rig", makeSub());
    const b2 = await reg.attach("b@rig", makeSub());
    expect(b1).not.toBe(b2);
    expect(reg.size).toBe(2);
    b1.dispose();
    b2.dispose();
  });

  it("evicts a broker from the registry once its last subscriber detaches", async () => {
    const reg = new TerminalBrokerRegistry(makeTmux(), { pollMs: 10 });
    const sub = makeSub();
    const broker = await reg.attach("dev@rig", sub);
    expect(reg.size).toBe(1);
    broker.detach(sub);
    await vi.waitFor(() => {
      expect(reg.size).toBe(0);
    }, { timeout: 1000 });
  });

  it("reattach during broker teardown creates a fresh broker and does not close with 1011 (#2670)", async () => {
    let releaseTeardown: () => void = () => {};
    const teardownGate = new Promise<void>((r) => { releaseTeardown = r; });
    const stopPipePane = vi.fn(async () => {
      await teardownGate;
      return { ok: true as const };
    });
    const startPipePane = vi.fn(async () => ({ ok: true as const }));
    const reg = new TerminalBrokerRegistry(makeTmux({ stopPipePane, startPipePane }), { pollMs: 10 });
    const sub1 = makeSub();
    const sub2 = makeSub();

    const broker1 = await reg.attach("dev@rig", sub1);
    expect(reg.size).toBe(1);

    // sub1 detaches, starting broker1 teardown which awaits stopPipePane
    broker1.detach(sub1);

    // sub2 immediately reattaches to the same session while broker1 is tearing down
    const broker2Promise = reg.attach("dev@rig", sub2);

    await new Promise<void>((resolve) => setImmediate(resolve));
    const pipeStartsBeforeRelease = startPipePane.mock.calls.length;

    // Unblock broker1 teardown
    releaseTeardown();

    const broker2 = await broker2Promise;
    try {
      expect(pipeStartsBeforeRelease).toBe(1);
      expect(startPipePane).toHaveBeenCalledTimes(2);
      expect(broker2).not.toBe(broker1);
      expect(sub2.closed).toEqual([]);
      expect(broker2.subscriberCount).toBe(1);
    } finally {
      await broker2.dispose();
    }
  });

  it("concurrent reattaches during broker teardown all wait for prior teardown and share replacement (#2670)", async () => {
    let releaseTeardown: () => void = () => {};
    const teardownGate = new Promise<void>((r) => { releaseTeardown = r; });
    const stopPipePane = vi.fn(async () => {
      await teardownGate;
      return { ok: true as const };
    });
    const startPipePane = vi.fn(async () => ({ ok: true as const }));
    const reg = new TerminalBrokerRegistry(makeTmux({ stopPipePane, startPipePane }), { pollMs: 10 });
    const sub1 = makeSub();
    const sub2 = makeSub();
    const sub3 = makeSub();

    const broker1 = await reg.attach("dev@rig", sub1);
    broker1.detach(sub1);

    // Multiple subscribers reattach concurrently while broker1 teardown is blocked
    const broker2Promise = reg.attach("dev@rig", sub2);
    const broker3Promise = reg.attach("dev@rig", sub3);

    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(startPipePane).toHaveBeenCalledTimes(1);

    releaseTeardown();

    const [broker2, broker3] = await Promise.all([broker2Promise, broker3Promise]);
    try {
      expect(broker2).toBe(broker3);
      expect(broker2).not.toBe(broker1);
      expect(startPipePane).toHaveBeenCalledTimes(2);
      expect(sub2.closed).toEqual([]);
      expect(sub3.closed).toEqual([]);
      expect(broker2.subscriberCount).toBe(2);
    } finally {
      await broker2.dispose();
    }
  });
});

// ---- lifecycle hardening (dev1-guard watchpoints) ---------------------------

describe("TerminalSessionBroker - lifecycle hardening", () => {
  it("singleflight: CONCURRENT first attaches do not race into two pipes", async () => {
    // A delayed startPipePane widens the race window so all three attaches are
    // in flight together; the synchronous started-guard must still yield one pipe.
    const startPipePane = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return { ok: true as const };
    });
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({ startPipePane }), { pollMs: 10 }));
    await Promise.all([broker.attach(makeSub()), broker.attach(makeSub()), broker.attach(makeSub())]);
    expect(startPipePane).toHaveBeenCalledOnce();
    expect(broker.subscriberCount).toBe(3);
  });

  it("fanout isolation: a throwing subscriber does not break others and is detached", async () => {
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux(), { pollMs: 10 }));
    const good = makeSub();
    const bad: FakeSub = {
      received: [],
      closed: [],
      send: () => { throw new Error("dead socket"); },
      close: () => {},
    };
    await broker.attach(good);
    await broker.attach(bad);
    expect(broker.subscriberCount).toBe(2);

    fs.appendFileSync(broker.pipeOutputPath!, "ISOLATION-DATA");
    await vi.waitFor(() => {
      expect(good.received.join("")).toContain("ISOLATION-DATA");
      expect(broker.subscriberCount).toBe(1); // the throwing subscriber was detached
    }, { timeout: 1000 });
  });

  it("last-detach unlinks even a NON-EMPTY pipe file (AC-7 no temp leak)", async () => {
    const broker = new TerminalSessionBroker("dev@rig", makeTmux(), { pollMs: 10 });
    const a = makeSub();
    await broker.attach(a);
    const path = broker.pipeOutputPath!;
    fs.appendFileSync(path, "real accumulated terminal output bytes");
    expect(fs.statSync(path).size).toBeGreaterThan(0);

    broker.detach(a);
    await vi.waitFor(() => {
      expect(fs.existsSync(path)).toBe(false);
    }, { timeout: 1000 });
  });

  it("registry: CONCURRENT attaches to one session share ONE broker / ONE pipe", async () => {
    const startPipePane = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return { ok: true as const };
    });
    const reg = new TerminalBrokerRegistry(makeTmux({ startPipePane }), { pollMs: 10 });
    const [b1, b2] = await Promise.all([
      reg.attach("dev@rig", makeSub()),
      reg.attach("dev@rig", makeSub()),
    ]);
    expect(b1).toBe(b2);
    expect(reg.size).toBe(1);
    expect(startPipePane).toHaveBeenCalledOnce();
    b1.dispose();
  });

  it("registry: attach AFTER final-close creates a FRESH broker (no stale reuse)", async () => {
    const reg = new TerminalBrokerRegistry(makeTmux(), { pollMs: 10 });
    const sub1 = makeSub();
    const first = await reg.attach("dev@rig", sub1);
    first.detach(sub1);
    await vi.waitFor(() => { expect(reg.size).toBe(0); }, { timeout: 1000 });

    const sub2 = makeSub();
    const second = await reg.attach("dev@rig", sub2);
    expect(second).not.toBe(first);
    expect(reg.size).toBe(1);
    second.dispose();
  });
});

// ---- AC-5 / FR-4 broker-owned shared history ring ---------------------------
// dev1-guard code-review BLOCKING: late subscribers must get the broker-owned
// shared recent-output history (the bytes that scrolled off the first
// subscriber), not only their own visible-screen capture + future fanout.
describe("TerminalSessionBroker - shared history ring (AC-5)", () => {
  it("a LATE subscriber receives the broker-owned history that scrolled off the first subscriber", async () => {
    const startPipePane = vi.fn(async () => ({ ok: true as const }));
    // capturePaneScreen returns null so the ONLY path for B to see the
    // scrolled-off output is the broker-owned ring (not its own visible seed).
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({ startPipePane }), { pollMs: 10 }));
    const a = makeSub();
    await broker.attach(a);

    fs.appendFileSync(broker.pipeOutputPath!, "HISTORY-A-SAW-THEN-SCROLLED-OFF");
    await vi.waitFor(() => {
      expect(a.received.join("")).toContain("HISTORY-A-SAW-THEN-SCROLLED-OFF");
    }, { timeout: 1000 });

    const b = makeSub();
    await broker.attach(b);

    // B must receive the broker-owned history even though its capturePaneScreen is null.
    expect(b.received.join("")).toContain("HISTORY-A-SAW-THEN-SCROLLED-OFF");
    // ...and still no second pipe (FR-1 preserved).
    expect(startPipePane).toHaveBeenCalledOnce();
  });

  it("a LATE subscriber skips unsafe TUI repaint history and receives the current screen snapshot", async () => {
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({
      capturePaneScreen: async () => "CURRENT SCREEN",
      getPaneCursorPosition: async () => ({ x: 0, y: 0, width: 120, height: 40 }),
    }), { pollMs: 10 }));
    const a = makeSub();
    await broker.attach(a);

    fs.appendFileSync(
      broker.pipeOutputPath!,
      "\x1b[2J\x1b[12;1HSTALE TUI PROMPT\x1b[13;1Hoverpainted status",
    );
    await vi.waitFor(() => {
      expect(a.received.join("")).toContain("STALE TUI PROMPT");
    }, { timeout: 1000 });

    const b = makeSub();
    await broker.attach(b);
    const bSeed = b.received.join("");

    expect(bSeed).not.toContain("STALE TUI PROMPT");
    expect(bSeed).not.toContain("overpainted status");
    expect(bSeed).toContain("CURRENT SCREEN");
  });

  it("the history ring is bounded under sustained output", async () => {
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux(), { pollMs: 5, maxHistoryBytes: 2048 }));
    await broker.attach(makeSub());
    const path = broker.pipeOutputPath!;
    for (let i = 0; i < 20; i++) {
      fs.appendFileSync(path, "Y".repeat(300)); // 300-byte chunks, each < the 2048 cap
      await new Promise((r) => setTimeout(r, 8));
    }
    expect(broker.historyByteLength).toBeGreaterThan(0);
    expect(broker.historyByteLength).toBeLessThanOrEqual(2048);
  });

  it("the history ring is cleared on final detach (no carry-over / leak)", async () => {
    const broker = new TerminalSessionBroker("dev@rig", makeTmux(), { pollMs: 10 });
    const a = makeSub();
    await broker.attach(a);
    fs.appendFileSync(broker.pipeOutputPath!, "transient history");
    await vi.waitFor(() => { expect(broker.historyByteLength).toBeGreaterThan(0); }, { timeout: 1000 });

    broker.detach(a);
    await vi.waitFor(() => { expect(broker.historyByteLength).toBe(0); }, { timeout: 1000 });
  });
});

// ---- concurrent attach FAILURE (dev1-guard re-review watchpoint) ------------
// A concurrent later attach must not be left live on a torn-down broker when
// the shared open fails. All concurrent attaches await the same open result and
// every subscriber closes honestly (no-live-terminal-lies).
describe("TerminalSessionBroker - concurrent attach failure (honest close)", () => {
  it("concurrent first attaches with a DEAD session close ALL subscribers honestly (1008), none left live", async () => {
    let evicted = 0;
    const broker = new TerminalSessionBroker("dead@rig", makeTmux({
      hasSession: async () => { await new Promise((r) => setTimeout(r, 20)); return false; },
    }), { pollMs: 10, onEmpty: () => { evicted += 1; } });
    const a = makeSub();
    const b = makeSub();

    await Promise.all([broker.attach(a), broker.attach(b)]);

    expect(a.closed[0]?.code).toBe(1008);
    expect(b.closed[0]?.code).toBe(1008); // the co-waiter is NOT left live
    expect(broker.subscriberCount).toBe(0);
    expect(evicted).toBe(1); // evicted exactly once
  });

  it("concurrent first attaches with a PIPE-START failure close ALL subscribers (1011), no temp leak", async () => {
    let capturedPath: string | null = null;
    const broker = new TerminalSessionBroker("dev@rig", makeTmux({
      startPipePane: async (_n: string, p: string) => {
        capturedPath = p;
        await new Promise((r) => setTimeout(r, 20));
        return { ok: false as const, code: "pipe_fail", message: "pipe boom" };
      },
    }), { pollMs: 10 });
    const a = makeSub();
    const b = makeSub();

    await Promise.all([broker.attach(a), broker.attach(b)]);

    expect(a.closed[0]?.code).toBe(1011);
    expect(b.closed[0]?.code).toBe(1011);
    expect(broker.subscriberCount).toBe(0);
    if (capturedPath) expect(fs.existsSync(capturedPath)).toBe(false);
  });

  it("registry: concurrent attaches to a dead session close all and evict the broker (size 0)", async () => {
    const reg = new TerminalBrokerRegistry(makeTmux({
      hasSession: async () => { await new Promise((r) => setTimeout(r, 20)); return false; },
    }), { pollMs: 10 });
    const a = makeSub();
    const b = makeSub();

    await Promise.all([reg.attach("dead@rig", a), reg.attach("dead@rig", b)]);

    expect(a.closed[0]?.code).toBe(1008);
    expect(b.closed[0]?.code).toBe(1008);
    await vi.waitFor(() => { expect(reg.size).toBe(0); }, { timeout: 1000 });
  });
});

// ---- teardown-during-seed race (dev1-guard round-3 watchpoint) --------------
// A late attach blocked in its async seed must NOT be added to a broker that
// got torn down (session death / dispose) while the seed was pending - it must
// close honestly with the remembered teardown reason, never go live silently.
describe("TerminalSessionBroker - teardown during seed (honest close)", () => {
  it("a late attach blocked in seed while the session dies closes honestly (1001) and is NOT added", async () => {
    let releaseCapture!: () => void;
    const blocked = new Promise<string | null>((res) => { releaseCapture = () => res("late-screen"); });
    let captureCalls = 0;
    let alive = true;
    let evicted = 0;
    const broker = new TerminalSessionBroker("dev@rig", makeTmux({
      hasSession: async () => alive,
      capturePaneScreen: async () => {
        captureCalls += 1;
        // The FIRST subscriber's seed resolves immediately; the late
        // subscriber's seed blocks until we release it.
        return captureCalls === 1 ? "first-screen" : blocked;
      },
    }), { pollMs: 10, livenessMs: 15, onEmpty: () => { evicted += 1; } });

    const a = makeSub();
    await broker.attach(a); // first subscriber attached, broker live + liveness running

    const b = makeSub();
    const bAttach = broker.attach(b); // blocks inside seed (capturePaneScreen)

    // Session dies while B is mid-seed; liveness fires and tears the broker down.
    alive = false;
    await vi.waitFor(() => { expect(a.closed[0]?.code).toBe(1001); }, { timeout: 1000 });

    releaseCapture(); // B's seed now resolves
    await bAttach;

    expect(b.closed[0]?.code).toBe(1001); // honest close with the remembered death reason
    expect(broker.subscriberCount).toBe(0); // B was NOT added to the dead broker
    expect(evicted).toBe(1);
  });
});

describe("TerminalSessionBroker - the last viewer leaves while another attaches", () => {
  // Two viewers of one seat: A is attached, B opens, A leaves before B has finished attaching. B used to close with
  // 1011 "terminal broker unavailable" while the seat kept running; an attach in flight now counts as a viewer.
  it("keeps the broker up for an attach still in its seed, and tears down when that viewer leaves", async () => {
    let releaseCapture!: () => void;
    const blocked = new Promise<string | null>((res) => { releaseCapture = () => res("b-screen"); });
    let captureCalls = 0;
    let evicted = 0;
    const stopPipePane = vi.fn(async () => ({ ok: true as const }));
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({
      stopPipePane,
      capturePaneScreen: async () => {
        captureCalls += 1;
        return captureCalls === 1 ? "a-screen" : blocked;
      },
    }), { pollMs: 10, onEmpty: () => { evicted += 1; } }));

    const a = makeSub();
    await broker.attach(a);
    const b = makeSub();
    const bAttach = broker.attach(b); // blocks in its seed

    broker.detach(a); // the last attached viewer leaves while B is still attaching
    expect(broker.isTorndown).toBe(false);
    expect(stopPipePane).not.toHaveBeenCalled();

    releaseCapture();
    await bAttach;
    expect(b.closed).toEqual([]);
    expect(broker.subscriberCount).toBe(1);
    fs.appendFileSync(broker.pipeOutputPath!, "after-a-left");
    await vi.waitFor(() => { expect(b.received.join("")).toContain("after-a-left"); }, { timeout: 1000 });

    broker.detach(b); // now the last viewer, with no attach in flight
    await broker.teardownComplete;
    expect(stopPipePane).toHaveBeenCalledWith("dev@rig");
    expect(evicted).toBe(1);
  });

  it("keeps the broker up for an attach that has started but not yet reached its seed", async () => {
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux(), { pollMs: 10 }));
    const a = makeSub();
    await broker.attach(a);
    const b = makeSub();
    const bAttach = broker.attach(b); // still awaiting the (already open) pipe
    broker.detach(a);
    await bAttach;
    expect(b.closed).toEqual([]);
    expect(broker.subscriberCount).toBe(1);
    expect(broker.isTorndown).toBe(false);
  });

  it("registry: B attaching as A leaves gets the same live broker, not a 1011 close", async () => {
    let releaseCapture!: () => void;
    const blocked = new Promise<string | null>((res) => { releaseCapture = () => res("b-screen"); });
    let captureCalls = 0;
    const startPipePane = vi.fn(async () => ({ ok: true as const }));
    const registry = new TerminalBrokerRegistry(makeTmux({
      startPipePane,
      capturePaneScreen: async () => {
        captureCalls += 1;
        return captureCalls === 1 ? "a-screen" : blocked;
      },
    }), { pollMs: 10 });

    const a = makeSub();
    const brokerA = await registry.attach("dev@rig", a);
    track(brokerA);
    const b = makeSub();
    const bAttach = registry.attach("dev@rig", b);
    await vi.waitFor(() => { expect(captureCalls).toBe(2); }, { timeout: 1000 }); // B is in its seed
    brokerA.detach(a);
    releaseCapture();
    const brokerB = await bAttach;

    expect(b.closed).toEqual([]);
    expect(brokerB).toBe(brokerA);
    expect(registry.get("dev@rig")).toBe(brokerA);
    expect(startPipePane).toHaveBeenCalledTimes(1);
  });
});

// The adapter models capture-pane: it returns SGR only when the caller asks for -e.
describe("terminal snapshot styling (#2598)", () => {
  const styled = "\x1b[2msuggestion\x1b[0m\nplain";
  const captureScreen = async (_name: string, opts?: { escapeSequences?: boolean }) =>
    opts?.escapeSequences ? styled : "suggestion\nplain";

  it("keeps a dim suggestion on every attach", async () => {
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({
      capturePaneScreen: captureScreen,
    })));
    for (const sub of [makeSub(), makeSub()]) {
      await broker.attach(sub);
      expect(sub.received[0]).toContain("\x1b[2msuggestion\x1b[0m");
    }
  });

  it("keeps dim text in the selected scroll-back window", async () => {
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({
      capturePaneContent: async (_name: string, _lines: number, opts?: { escapeSequences?: boolean }) =>
        opts?.escapeSequences ? "\x1b[2mhistory\x1b[0m\nplain\nlive" : "history\nplain\nlive",
    }), { rows: 2 }));
    const sub = makeSub();
    await broker.attach(sub);
    await broker.scroll(sub, 1);
    expect(sub.received.at(-1)).toContain("\x1b[1;1H\x1b[2mhistory\x1b[0m");
    expect(sub.received.at(-1)).toContain("\x1b[2;1Hplain");
    expect(sub.received.at(-1)).not.toContain("live");
  });

  it("replays dim from above the first visible scroll-back row", async () => {
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({
      capturePaneContent: async () => "\x1b[2molder\ncontinued\nlast\x1b[0m\nlive\nbottom",
    }), { rows: 2 }));
    const sub = makeSub();
    await broker.attach(sub);
    await broker.scroll(sub, 2);
    expect(sub.received.at(-1)).toBe("\x1b[0m\x1b[2J\x1b[2m\x1b[1;1Hcontinued\x1b[2;1Hlast\x1b[0m\x1b[0m\x1b[H");
    expect(sub.received.at(-1)).not.toContain("older");
  });

  it("keeps a dim suggestion when returning from scroll-back to live", async () => {
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({
      capturePaneScreen: captureScreen,
      capturePaneContent: async () => "history\nplain\nlive",
    }), { rows: 2 }));
    const sub = makeSub();
    await broker.attach(sub);
    await broker.scroll(sub, 1);
    const beforeReturn = sub.received.length;
    await broker.scroll(sub, 0);
    expect(sub.received.length).toBe(beforeReturn + 1);
    expect(sub.received.at(-1)).toContain("\x1b[2msuggestion\x1b[0m");
  });
});

// ---- OPR.0.4.0.39 per-subscriber scroll-back (tmux capture-pane window) ------
// The live xterm screen is only the current `rows`; scrolling UP must show tmux
// SCROLLBACK. Because the broker fans ONE pipe out to many viewers, scroll-back is
// per-subscriber and READ-ONLY on the pane (capture-pane history window), not a
// pane-global copy-mode (which would freeze every viewer). A scrolled subscriber is
// painted a static history window and SKIPPED by the live fanout until it returns to
// the bottom (offset 0), where it repaints the live screen and rejoins the fanout.
describe("TerminalSessionBroker - Find in the pane's history", () => {
  type Found = { total: number; index: number; offset: number; row: number; searched: number; text: string; asked: number };
  // Real tmux: `capture-pane -S -N` ends at the live bottom with ~N history lines above the screen. L1..L60, L60 the live bottom.
  const BUF = Array.from({ length: 60 }, (_, i) => (i === 9 ? "an \x1b[1mErr\x1b[0mor at L10" : i === 29 ? "error at L30" : i === 58 ? "error at L59" : `L${i + 1}`));
  const ROWS = 5;
  const tmuxFor = (buf: string[] | null) => makeTmux({
    capturePaneContent: vi.fn(async (_n: string, n: number) => (buf ? buf.slice(buf.length - Math.min(buf.length, n + ROWS)).join("\n") : null)),
    capturePaneScreen: async () => (buf ? buf.slice(-ROWS).join("\n") : null),
  });
  const viewer = () => {
    const found: Found[] = [], scrolled: Array<[number, boolean]> = [];
    return { found, scrolled, sub: { ...makeSub(), geometry: () => {}, scrolled: (o: number, t: boolean) => { scrolled.push([o, t]); }, found: (f: Found) => { found.push(f); } } };
  };

  it("finds lines newest first, case-insensitive and through colour, reads FIND_LINES back, and says how far it searched", async () => {
    const tmux = tmuxFor(BUF);
    const broker = track(new TerminalSessionBroker("dev@rig", tmux, { pollMs: 10, rows: ROWS }));
    const v = viewer();
    await broker.attach(v.sub);
    await broker.find(v.sub, "ERROR", 1);
    expect(tmux.capturePaneContent).toHaveBeenLastCalledWith("dev@rig", FIND_LINES + ROWS, { escapeSequences: true });
    // Matches, newest first: L59 (on the live screen), L30, L10 (its "Err" in bold). Index 1 is L30, drawn mid-window.
    expect(v.found.at(-1)).toEqual({ total: 3, index: 1, offset: 28, row: 2, searched: 60, text: "ERROR", asked: 1 });
    const painted = v.sub.received.at(-1)!;
    expect(painted).toContain("\x1b[3;1Herror at L30");
    expect(painted).toContain("\x1b[1;1HL28");
    expect(painted).not.toContain("L33");
    expect(v.scrolled.at(-1)).toEqual([28, false]);
  });

  it("Next past the oldest match wraps to the newest; one on the live screen goes back to live", async () => {
    const broker = track(new TerminalSessionBroker("dev@rig", tmuxFor(BUF), { pollMs: 10, rows: ROWS }));
    const v = viewer();
    await broker.attach(v.sub);
    await broker.find(v.sub, "error", 2);
    expect(v.found.at(-1)).toEqual({ total: 3, index: 2, offset: 48, row: 2, searched: 60, text: "error", asked: 2 });   // L10, mid-window (L8..L12)
    await broker.find(v.sub, "error", 3);
    // Wrapped to index 0: L59 is on the live screen, so this viewer goes live and the row is on the screen (L56..L60, row 3).
    expect(v.found.at(-1)).toEqual({ total: 3, index: 0, offset: 0, row: 3, searched: 60, text: "error", asked: 3 });
    expect(v.scrolled.at(-1)).toEqual([0, false]);
    await broker.find(v.sub, "error", -1);
    expect(v.found.at(-1)).toMatchObject({ index: 2 });
  });

  it("no match says how many lines were searched; an unreadable pane says none; words that are only spaces find nothing, and say so", async () => {
    const broker = track(new TerminalSessionBroker("dev@rig", tmuxFor(BUF), { pollMs: 10, rows: ROWS }));
    const v = viewer();
    await broker.attach(v.sub);
    await broker.find(v.sub, "nowhere", 0);
    expect(v.found.at(-1)).toEqual({ total: 0, index: 0, offset: 0, row: -1, searched: 60, text: "nowhere", asked: 0 });
    await broker.find(v.sub, "   ", 0);
    expect(v.found.at(-1)).toEqual({ total: 0, index: 0, offset: 0, row: -1, searched: 0, text: "   ", asked: 0 });
    const gone = track(new TerminalSessionBroker("dev@rig", tmuxFor(null), { pollMs: 10, rows: ROWS }));
    const w = viewer();
    await gone.attach(w.sub);
    await gone.find(w.sub, "error", 0);
    expect(w.found.at(-1)).toEqual({ total: 0, index: 0, offset: 0, row: -1, searched: 0, text: "error", asked: 0 });
  });

  it("an index that isn't a finite number reads as 0, never NaN", async () => {
    const broker = track(new TerminalSessionBroker("dev@rig", tmuxFor(BUF), { pollMs: 10, rows: ROWS }));
    const v = viewer();
    await broker.attach(v.sub);
    await broker.find(v.sub, "error", Infinity);
    expect(v.found.at(-1)).toEqual({ total: 3, index: 0, offset: 0, row: 3, searched: 60, text: "error", asked: 0 });
    expect(v.scrolled.every(([o]) => Number.isFinite(o))).toBe(true);
  });

  it("a live-screen match whose repaint a newer scroll overtakes sends no answer: the newer request owns the view", async () => {
    let slow = false, release = () => {};
    const tmux = makeTmux({
      capturePaneContent: vi.fn(async (_n: string, n: number) => BUF.slice(BUF.length - Math.min(BUF.length, n + ROWS)).join("\n")),
      capturePaneScreen: async () => { if (slow) await new Promise<void>((r) => { release = r; }); return BUF.slice(-ROWS).join("\n"); },
    });
    const broker = track(new TerminalSessionBroker("dev@rig", tmux, { pollMs: 10, rows: ROWS }));
    const v = viewer();
    await broker.attach(v.sub);
    slow = true;
    const finding = broker.find(v.sub, "error", 0);   // L59 is on the live screen: it repaints live first
    await new Promise((r) => setTimeout(r, 20));
    const wheel = broker.scroll(v.sub, 5);   // the person scrolls while that repaint waits
    release(); await finding; await wheel;
    expect(v.found).toEqual([]);
  });

  it("the top of the history only when the read reached its start, not the edge of what Find reads", async () => {
    const short = ["error first", ...BUF.slice(1)];
    const a = track(new TerminalSessionBroker("dev@rig", tmuxFor(short), { pollMs: 10, rows: ROWS }));
    const v = viewer();
    await a.attach(v.sub);
    await a.find(v.sub, "error first", 0);
    expect(v.scrolled.at(-1)).toEqual([55, true]);
    const long = ["error first", ...Array.from({ length: FIND_LINES + ROWS - 1 }, (_, i) => `M${i}`)];
    const b = track(new TerminalSessionBroker("dev@rig", tmuxFor(long), { pollMs: 10, rows: ROWS }));
    const w = viewer();
    await b.attach(w.sub);
    await b.find(w.sub, "error first", 0);
    expect(w.scrolled.at(-1)).toEqual([FIND_LINES, false]);
  });
});

describe("TerminalSessionBroker - per-subscriber scroll-back (OPR.0.4.0.39)", () => {
  it("a geometry viewer hears where its scroll-back landed: the offset, or less at the top of the history; 0 back at live", async () => {
    const BUF = Array.from({ length: 20 }, (_, i) => `L${i + 1}`);
    const ROWS = 3;
    const capturePaneContent = vi.fn(async (_n: string, n: number) => BUF.slice(BUF.length - Math.min(BUF.length, n + ROWS)).join("\n"));
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({ capturePaneContent, capturePaneScreen: async () => "L18\nL19\nL20" }), { pollMs: 10, rows: ROWS }));
    const heard: Array<[number, boolean]> = [];
    const a = { ...makeSub(), geometry: () => {}, scrolled: (o: number, top: boolean) => { heard.push([o, top]); } };
    await broker.attach(a);
    await broker.scroll(a, 5);
    expect(heard.at(-1)).toEqual([5, false]);
    await broker.scroll(a, 1000);   // past the top: the window starts at L1, which is 17 lines above the live bottom
    expect(heard.at(-1)).toEqual([17, true]);
    await broker.scroll(a, 0);
    expect(heard.at(-1)).toEqual([0, false]);
  });

  it("scroll(offset>0) paints a BOTTOM-anchored tmux history window (offset lines up) to ONLY that subscriber", async () => {
    // Model REAL tmux: `capture-pane -p -S -N` returns a buffer that ENDS at the live
    // bottom and contains ~N lines of history ABOVE the visible screen PLUS the screen
    // (so ~N + rows lines). L1..L200 with L200 = the live bottom row.
    const BUF = Array.from({ length: 200 }, (_, i) => `L${i + 1}`);
    const ROWS = 3;
    const capturePaneContent = vi.fn(async (_n: string, n: number) => {
      const count = Math.min(BUF.length, n + ROWS); // -S -N => ~N + rows lines, bottom-anchored
      return BUF.slice(BUF.length - count).join("\n");
    });
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({ capturePaneContent }), { pollMs: 10, rows: ROWS }));
    const a = makeSub();
    const b = makeSub();
    await broker.attach(a);
    await broker.attach(b);
    const aBefore = a.received.length;
    const bBefore = b.received.length;

    await broker.scroll(a, 3); // wheel up 3 lines from the live bottom (L200)

    // Captures (offset + rows) = 3 + 3 = 6 lines back; the painted window is `rows` (3)
    // lines ending `offset` (3) ABOVE the live bottom: bottom row = L200 - 3 = L197,
    // so the window is L195..L197 (NOT the older top of the capture, NOT the live tail).
    expect(capturePaneContent).toHaveBeenCalledWith("dev@rig", 6, { escapeSequences: true });
    expect(a.received.length).toBe(aBefore + 1);
    const painted = a.received[a.received.length - 1]!;
    expect(painted.startsWith("\x1b[0m\x1b[2J")).toBe(true);
    expect(painted).toContain("\x1b[1;1HL195");
    expect(painted).toContain("\x1b[2;1HL196");
    expect(painted).toContain("\x1b[3;1HL197");
    expect(painted).not.toContain("L198"); // L198..L200 are within the offset (toward live)
    expect(painted).not.toContain("L194"); // above the rows-tall window
    // b (live, never scrolled) is untouched by a's scroll - per-subscriber.
    expect(b.received.length).toBe(bBefore);
  });

  it("a scrolled-back subscriber is SKIPPED by the live fanout; the live viewer still streams", async () => {
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({
      capturePaneContent: async () => "x1\nx2\nx3\nx4",
    }), { pollMs: 10, rows: 3 }));
    const a = makeSub();
    const b = makeSub();
    await broker.attach(a);
    await broker.attach(b);

    await broker.scroll(a, 2); // a is now viewing a static history window
    const aAfterScroll = a.received.length;

    fs.appendFileSync(broker.pipeOutputPath!, "LIVE-AFTER-SCROLL");
    await vi.waitFor(() => {
      expect(b.received.join("")).toContain("LIVE-AFTER-SCROLL");
    }, { timeout: 1000 });
    // a was scrolled back: the live byte must NOT overwrite its history view.
    expect(a.received.length).toBe(aAfterScroll);
    expect(a.received.join("")).not.toContain("LIVE-AFTER-SCROLL");
  });

  it("scroll(offset 0) repaints the live screen and the subscriber REJOINS the fanout", async () => {
    const capturePaneScreen = vi.fn(async () => "LIVE SCREEN");
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({
      capturePaneContent: async () => "g1\ng2\ng3\ng4",
      capturePaneScreen,
      getPaneCursorPosition: async () => ({ x: 0, y: 0, width: 90, height: 3 }),
    }), { pollMs: 10, rows: 3 }));
    const a = makeSub();
    await broker.attach(a);

    await broker.scroll(a, 2); // into history (skipped by fanout)
    capturePaneScreen.mockClear();
    const beforeReturn = a.received.length;

    await broker.scroll(a, 0); // back to the live bottom

    expect(capturePaneScreen).toHaveBeenCalledWith("dev@rig", { escapeSequences: true });
    expect(a.received.length).toBe(beforeReturn + 1);
    expect(a.received[a.received.length - 1]!).toContain("LIVE SCREEN");

    // ...and it rejoins the live fanout (no longer skipped).
    fs.appendFileSync(broker.pipeOutputPath!, "BACK-TO-LIVE-STREAM");
    await vi.waitFor(() => {
      expect(a.received.join("")).toContain("BACK-TO-LIVE-STREAM");
    }, { timeout: 1000 });
  });

  it("holds live fanout until the scroll-to-bottom repaint completes", async () => {
    let blockRepaint = false;
    let releaseRepaint!: () => void;
    let repaintStarted!: () => void;
    const repaintGate = new Promise<void>((resolve) => { releaseRepaint = resolve; });
    const repaintStartedGate = new Promise<void>((resolve) => { repaintStarted = resolve; });
    const capturePaneScreen = vi.fn(async () => {
      if (blockRepaint) {
        repaintStarted();
        await repaintGate;
      }
      return "CURRENT-SCREEN";
    });
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({
      capturePaneContent: async () => "history-1\nhistory-2\nhistory-3",
      capturePaneScreen,
    }), { pollMs: 10, rows: 3 }));
    const scrolled = makeSub();
    const live = makeSub();
    await broker.attach(scrolled);
    await broker.attach(live);
    await broker.scroll(scrolled, 2);

    blockRepaint = true;
    const repaint = broker.scroll(scrolled, 0);
    await repaintStartedGate;
    scrolled.received.length = 0;
    live.received.length = 0;
    fs.appendFileSync(broker.pipeOutputPath!, "LIVE-DURING-REPAINT");

    await vi.waitFor(() => {
      expect(live.received.join("")).toContain("LIVE-DURING-REPAINT");
    }, { timeout: 1000 });
    expect(scrolled.received.join("")).not.toContain("LIVE-DURING-REPAINT");

    releaseRepaint();
    await repaint;
    expect(scrolled.received.join("")).toContain("CURRENT-SCREEN");

    fs.appendFileSync(broker.pipeOutputPath!, "LIVE-AFTER-REPAINT");
    await vi.waitFor(() => {
      expect(scrolled.received.join("")).toContain("LIVE-AFTER-REPAINT");
    }, { timeout: 1000 });
  });

  it("a slow scroll-back capture that finishes after a return to live paints nothing", async () => {
    let releaseHistory!: () => void;
    const historyGate = new Promise<void>((resolve) => { releaseHistory = resolve; });
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({
      capturePaneContent: async () => { await historyGate; return "OLD-1\nOLD-2\nOLD-3\nOLD-4"; },
      capturePaneScreen: async () => "LIVE-SCREEN",
    }), { pollMs: 10, rows: 3 }));
    const a = makeSub();
    await broker.attach(a);
    a.received.length = 0;

    const back = broker.scroll(a, 2); // its capture waits
    await broker.scroll(a, 0); // the newer return to live
    releaseHistory();
    await back;
    fs.appendFileSync(broker.pipeOutputPath!, "LIVE-BYTES");
    await vi.waitFor(() => {
      expect(a.received.join("")).toContain("LIVE-BYTES");
    }, { timeout: 1000 });

    const painted = a.received.join("");
    expect(painted).toContain("LIVE-SCREEN");
    expect(painted).not.toContain("OLD-");
  });

  it("a return to live that finishes after a newer scroll-back keeps the newer offset and paints nothing", async () => {
    let releaseScreen!: () => void;
    let screenStarted!: () => void;
    const screenGate = new Promise<void>((resolve) => { releaseScreen = resolve; });
    const screenStartedGate = new Promise<void>((resolve) => { screenStarted = resolve; });
    let blockScreen = false;
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({
      capturePaneContent: async () => "OLD-1\nOLD-2\nOLD-3\nOLD-4",
      capturePaneScreen: async () => {
        if (blockScreen) { screenStarted(); await screenGate; }
        return "LIVE-SCREEN";
      },
    }), { pollMs: 10, rows: 3 }));
    const a = makeSub();
    const live = makeSub();
    await broker.attach(a);
    await broker.attach(live);
    await broker.scroll(a, 2);

    blockScreen = true;
    const toLive = broker.scroll(a, 0);
    await screenStartedGate;
    await broker.scroll(a, 1); // newer: back into history
    a.received.length = 0;
    releaseScreen();
    await toLive;

    // The stale return to live neither repaints the live screen over history nor rejoins the fanout.
    expect(a.received.join("")).not.toContain("LIVE-SCREEN");
    fs.appendFileSync(broker.pipeOutputPath!, "LIVE-BYTES");
    await vi.waitFor(() => {
      expect(live.received.join("")).toContain("LIVE-BYTES");
    }, { timeout: 1000 });
    expect(a.received.join("")).not.toContain("LIVE-BYTES");
  });

  it("a scroll-back capture from before a detach paints nothing after the same viewer attaches again", async () => {
    let releaseStale!: () => void;
    let staleStarted!: () => void;
    const staleGate = new Promise<void>((resolve) => { releaseStale = resolve; });
    const staleStartedGate = new Promise<void>((resolve) => { staleStarted = resolve; });
    let captures = 0;
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({
      capturePaneContent: async () => {
        captures += 1;
        if (captures === 1) { staleStarted(); await staleGate; return "STALE-1\nSTALE-2\nSTALE-3\nSTALE-4"; }
        return "NEW-1\nNEW-2\nNEW-3\nNEW-4";
      },
    }), { pollMs: 10, rows: 3 }));
    await broker.attach(makeSub()); // keeps the broker alive across the detach
    const a = makeSub();
    await broker.attach(a);

    const stale = broker.scroll(a, 2);
    await staleStartedGate;
    broker.detach(a);
    await broker.attach(a);
    await broker.scroll(a, 1);
    a.received.length = 0;
    releaseStale();
    await stale;

    expect(a.received.join("")).not.toContain("STALE-");
  });

  it("an older return to live whose size read finishes last does not send its older size", async () => {
    let size = { x: 0, y: 0, width: 80, height: 24 };
    let releaseOld!: () => void;
    let oldStarted!: () => void;
    const oldGate = new Promise<void>((resolve) => { releaseOld = resolve; });
    const oldStartedGate = new Promise<void>((resolve) => { oldStarted = resolve; });
    let holdNext = false;
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({
      capturePaneScreen: async () => "LIVE-SCREEN",
      getPaneCursorPosition: async () => {
        const read = size; // the size when the read starts
        if (holdNext) { holdNext = false; oldStarted(); await oldGate; }
        return read;
      },
    }), { pollMs: 10, rows: 3 }));
    const sizes: Array<[number, number]> = [];
    const a: TerminalSubscriber = { ...makeSub(), geometry: (cols, rows) => { sizes.push([cols, rows]); } };
    await broker.attach(a);
    expect(sizes).toEqual([[80, 24]]);

    holdNext = true;
    const older = broker.scroll(a, 0); // reads 80x24, then waits
    await oldStartedGate;
    size = { x: 0, y: 0, width: 100, height: 30 };
    await broker.scroll(a, 0); // reads and sends 100x30
    releaseOld();
    await older;

    expect(sizes).toEqual([[80, 24], [100, 30]]);
  });

  it("clamps a very large or exponent-form offset before it reaches the capture", async () => {
    const capturePaneContent = vi.fn(async () => "h1\nh2\nh3");
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({ capturePaneContent }), { pollMs: 10, rows: 3 }));
    const a = makeSub();
    await broker.attach(a);

    await broker.scroll(a, 1e21);
    await broker.scroll(a, Number.MAX_SAFE_INTEGER);
    await broker.scroll(a, Infinity);
    for (const [, lines] of capturePaneContent.mock.calls as unknown as [string, number][]) {
      expect(Number.isSafeInteger(lines)).toBe(true);
      expect(lines).toBeLessThanOrEqual(1_000_000 + 3);
    }
    expect(capturePaneContent).toHaveBeenCalledTimes(3);

    capturePaneContent.mockClear();
    await broker.scroll(a, Number.NaN); // not a number: treated as live, no history capture
    expect(capturePaneContent).not.toHaveBeenCalled();
  });

  it("a failed history capture repaints the live screen and the viewer rejoins the fanout", async () => {
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({
      capturePaneContent: async () => { throw new Error("capture failed"); },
      capturePaneScreen: async () => "LIVE-SCREEN",
    }), { pollMs: 10, rows: 3 }));
    const a = makeSub();
    await broker.attach(a);
    a.received.length = 0;

    await broker.scroll(a, 2);

    expect(a.received.join("")).toContain("LIVE-SCREEN");
    fs.appendFileSync(broker.pipeOutputPath!, "LIVE-BYTES");
    await vi.waitFor(() => {
      expect(a.received.join("")).toContain("LIVE-BYTES");
    }, { timeout: 1000 });
  });

  it("a failed history capture whose live repaint also fails keeps the viewer out of the fanout", async () => {
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({
      capturePaneContent: async () => null,
      capturePaneScreen: async () => null,
    }), { pollMs: 10, rows: 3 }));
    const a = makeSub();
    const live = makeSub();
    await broker.attach(a);
    await broker.attach(live);
    a.received.length = 0;

    await broker.scroll(a, 2);

    fs.appendFileSync(broker.pipeOutputPath!, "LIVE-BYTES");
    await vi.waitFor(() => {
      expect(live.received.join("")).toContain("LIVE-BYTES");
    }, { timeout: 1000 });
    expect(a.received.join("")).not.toContain("LIVE-BYTES");
  });

  it("a return to live whose repaint fails keeps the viewer on its history, out of the fanout", async () => {
    let screen: string | null = "LIVE-SCREEN";
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({
      capturePaneContent: async () => "OLD-1\nOLD-2\nOLD-3\nOLD-4",
      capturePaneScreen: async () => screen,
    }), { pollMs: 10, rows: 3 }));
    const a = makeSub();
    const live = makeSub();
    await broker.attach(a);
    await broker.attach(live);
    await broker.scroll(a, 2);

    screen = null;
    await broker.scroll(a, 0);
    a.received.length = 0;

    fs.appendFileSync(broker.pipeOutputPath!, "LIVE-BYTES");
    await vi.waitFor(() => {
      expect(live.received.join("")).toContain("LIVE-BYTES");
    }, { timeout: 1000 });
    expect(a.received.join("")).not.toContain("LIVE-BYTES");
  });

  it("scroll on an UNKNOWN subscriber is a no-op (never throws, sends nothing)", async () => {
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux(), { pollMs: 10, rows: 3 }));
    await broker.attach(makeSub());
    const ghost = makeSub(); // never attached
    await broker.scroll(ghost, 5);
    expect(ghost.received.length).toBe(0);
    expect(ghost.closed.length).toBe(0);
  });
});

// ---- explicit web pins release to inherited sizing --------------------------
// While a browser explicitly opts into fixed geometry the window is pinned (window-size manual). On last release the
// window gets its own `window-size` back, or has the override unset when it had none. The
// window is named by its id, and the pin is recorded on the window with its holders, so another live broker keeps it
// and a later broker gives back a pin whose holders are gone.

describe("TerminalSessionBroker - window sizing after the last viewer", () => {
  /** Holder tokens (`<pid>.<n>`) read as H. */
  const norm = (value: string) => value.replace(/\b\d+\.\d+\b/g, "H");
  const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;

  /** One fake tmux window `@2`, the session's current window: its own window-size, the pin record, every write. */
  function sizingTmux(own: string | null | undefined, overrides: Partial<BrokerTmux> = {}, recorded = "") {
    const window = { own, recorded };
    const calls: string[] = [];
    const restoreWindowOption = vi.fn(async (target: string, option: string, value: string | null) => {
      calls.push(`restore:${target}:${option}=${value}`);
      if (option === "window-size") window.own = value;
      else window.recorded = value ?? "";
      return { ok: true as const };
    });
    const tmux = makeTmux({
      readWindow: async (target) => (target === "dev@rig" || target === "@2" ? { id: "@2", userOption: window.recorded } : null),
      getWindowLocalOption: async () => window.own,
      setWindowOption: async (target, option, value) => {
        calls.push(norm(`set:${target}:${option}=${value}`));
        if (option === "window-size") window.own = value;
        else window.recorded = value;
        return { ok: true };
      },
      restoreWindowOption,
      ...overrides,
    });
    return { tmux, calls, window, restoreWindowOption };
  }

  function broker(tmux: BrokerTmux, onEmpty?: () => void): TerminalSessionBroker {
    return new TerminalSessionBroker("dev@rig", tmux, { pollMs: 10, onEmpty, fixedGeometry: true });
  }

  /** A viewer comes and goes; resolves once the broker is evicted. */
  async function visit(tmux: BrokerTmux): Promise<void> {
    let empty = false;
    const b = broker(tmux, () => { empty = true; });
    const a = makeSub();
    await b.attach(a);
    b.detach(a);
    await vi.waitFor(() => expect(empty).toBe(true));
  }

  it.each([
    ["the window's own value", "largest" as string | null],
    ["none (inherited)", null],
  ])("last opt-in viewer gives back %s, once", async (_, prior) => {
    const resizeWindow = vi.fn(async () => ({ ok: true as const }));
    const { tmux, calls, window, restoreWindowOption } = sizingTmux(prior, { resizeWindow });
    const evicted: string[] = [];
    const b = broker(tmux, () => { calls.push("empty"); evicted.push("dev@rig"); });
    const a = makeSub();
    const c = makeSub();
    await b.attach(a);
    await b.attach(c);
    expect(resizeWindow).toHaveBeenCalledWith("@2", 90, 27);
    b.detach(a);
    expect(restoreWindowOption).not.toHaveBeenCalled(); // a browser is still subscribed: still pinned
    b.detach(c);
    await vi.waitFor(() => expect(evicted).toEqual(["dev@rig"]));
    // Recorded on the window before the pin; given back, then the record dropped, before the registry lets a new broker read it.
    expect(calls).toEqual([
      `set:@2:@openrig-window-size-prior=${prior ?? "inherit"} H`,
      "set:@2:window-size=manual",
      `restore:@2:window-size=${prior}`,
      "restore:@2:@openrig-window-size-prior=null",
      "empty",
    ]);
    expect(window).toEqual({ own: prior, recorded: "" });
  });

  it.each(["first", "second"])("two brokers on one window: the pin lasts until the last leaves, whichever leaves %s", async (order) => {
    const { tmux, calls, window } = sizingTmux("largest");
    const [first, second] = [broker(tmux), broker(tmux)];
    const [a, c] = [makeSub(), makeSub()];
    await first.attach(a);
    await second.attach(c);
    expect(norm(window.recorded)).toBe("largest H H");
    const [leaves, stays] = order === "first" ? [[first, a], [second, c]] as const : [[second, c], [first, a]] as const;
    leaves[0].detach(leaves[1]);
    await vi.waitFor(() => expect(norm(window.recorded)).toBe("largest H"));
    expect(window.own).toBe("manual"); // the other browser still watches: still pinned
    expect(calls.filter((call) => call.startsWith("restore:"))).toEqual([]);
    stays[0].detach(stays[1]);
    await vi.waitFor(() => expect(window).toEqual({ own: "largest", recorded: "" }));
  });

  it("a pin held by a broker in another live daemon is kept; this broker only drops itself", async () => {
    const { tmux, window, restoreWindowOption } = sizingTmux("manual", {}, `largest ${process.ppid}.7`);
    await visit(tmux);
    expect(restoreWindowOption).not.toHaveBeenCalled();
    expect(window).toEqual({ own: "manual", recorded: `largest ${process.ppid}.7` });
  });

  it.each([
    ["the window's own value", "largest", "largest" as string | null],
    ["none (inherited)", "inherit", null],
  ])("a pin a broker never gave back (a daemon restart or crash) is given back by the next broker: %s", async (_, record, prior) => {
    const { tmux, window } = sizingTmux(prior);
    // The first broker's give-back never lands, as when its daemon stops.
    await visit({ ...tmux, restoreWindowOption: async () => ({ ok: true }) });
    expect(norm(window.recorded)).toBe(`${record} H`);
    expect(window.own).toBe("manual");
    await visit(tmux);
    expect(window).toEqual({ own: prior, recorded: "" });
  });

  it("a pin whose holder's daemon is gone is given back by the next broker", async () => {
    const { tmux, window } = sizingTmux("manual", {}, `largest ${deadPid}.1`);
    await visit(tmux);
    expect(window).toEqual({ own: "largest", recorded: "" });
  });

  it("a recorded manual is unset, so a leftover pin never leaves the window fixed", async () => {
    const { tmux, window } = sizingTmux("manual", {}, `manual ${deadPid}.1`);
    await visit(tmux);
    expect(window).toEqual({ own: null, recorded: "" });
  });

  it("a window that no longer lists this broker (a restarted tmux server reusing @2) is left alone", async () => {
    const { tmux, window, restoreWindowOption } = sizingTmux("largest");
    let empty = false;
    const b = broker(tmux, () => { empty = true; });
    const a = makeSub();
    await b.attach(a);
    Object.assign(window, { own: "smallest", recorded: "" }); // the new server's @2
    b.detach(a);
    await vi.waitFor(() => expect(empty).toBe(true));
    expect(restoreWindowOption).not.toHaveBeenCalled();
    expect(window).toEqual({ own: "smallest", recorded: "" });
  });

  it("a window fixed by hand after a lost pin keeps what it has; the stale record is ignored", async () => {
    const { tmux, window } = sizingTmux(null, {}, `largest ${deadPid}.1`);
    await visit(tmux);
    expect(window).toEqual({ own: null, recorded: "" });
  });

  it("a give-back that fails keeps the record for the next broker", async () => {
    const { tmux, window } = sizingTmux("largest", { restoreWindowOption: async () => ({ ok: false, code: "unavailable", message: "busy" }) });
    await visit(tmux);
    expect(window.own).toBe("manual");
    expect(norm(window.recorded)).toBe("largest H");
    const next = sizingTmux("manual", {}, window.recorded); // its holder is no longer live
    await visit(next.tmux);
    expect(next.window).toEqual({ own: "largest", recorded: "" });
  });

  it("a window whose sizing could not be read receives no untracked pin", async () => {
    const { tmux, restoreWindowOption } = sizingTmux(undefined);
    await visit(tmux);
    expect(restoreWindowOption).not.toHaveBeenCalled();
  });

  it("without a window id no untracked pin is made", async () => {
    const { tmux, calls, restoreWindowOption } = sizingTmux("largest", { readWindow: async () => null });
    await visit(tmux);
    expect(calls).toEqual([]);
    expect(restoreWindowOption).not.toHaveBeenCalled();
  });

  it("a pin record that cannot be written makes no manual override or resize", async () => {
    const resizeWindow = vi.fn(async () => ({ ok: true as const }));
    const { tmux, window } = sizingTmux("largest", {
      setWindowOption: async () => ({ ok: false, code: "unavailable", message: "busy" }), resizeWindow,
    });
    await visit(tmux);
    expect(resizeWindow).not.toHaveBeenCalled();
    expect(window).toEqual({ own: "largest", recorded: "" });
  });

  it("an explicit manual window without an OpenRig pin stays untouched by an opt-in browser", async () => {
    const resizeWindow = vi.fn(async () => ({ ok: true as const }));
    const { tmux, calls, window } = sizingTmux("manual", { resizeWindow });
    await visit(tmux);
    expect(resizeWindow).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(window).toEqual({ own: "manual", recorded: "" });
  });

  it("a failed open gives the sizing back too", async () => {
    const { tmux, window } = sizingTmux(null, {
      startPipePane: async () => ({ ok: false, code: "session_not_found", message: "gone" }),
    });
    const a = makeSub();
    await broker(tmux).attach(a);
    expect(a.closed[0]?.code).toBe(1011);
    expect(window).toEqual({ own: null, recorded: "" });
  });

  it("a probe that couldn't reach tmux closes the viewers and still gives the sizing back, before eviction", async () => {
    let probes = 0;
    const { tmux, calls, window } = sizingTmux("largest", { hasSession: async () => probes++ === 0 });
    const b = new TerminalSessionBroker("dev@rig", tmux, { fixedGeometry: true, pollMs: 10, livenessMs: 10, onEmpty: () => calls.push("empty") });
    const a = makeSub();
    await b.attach(a);
    await vi.waitFor(() => expect(calls.at(-1)).toBe("empty"));
    expect(a.closed[0]?.code).toBe(1001);
    expect(calls.slice(-3)).toEqual(["restore:@2:window-size=largest", "restore:@2:@openrig-window-size-prior=null", "empty"]);
    expect(window).toEqual({ own: "largest", recorded: "" });
  });

  it("dispose gives the sizing back before the registry can create a new broker", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const { tmux, calls } = sizingTmux("largest");
    const b = broker({ ...tmux, restoreWindowOption: async (...args) => { await held; return tmux.restoreWindowOption!(...args); } }, () => calls.push("empty"));
    await b.attach(makeSub());
    const disposed = b.dispose();
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).not.toContain("empty");
    release();
    await disposed;
    expect(calls.slice(-2)).toEqual(["restore:@2:@openrig-window-size-prior=null", "empty"]);
  });

  it("a broker disposed while it reads the sizing pins nothing", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const { tmux, calls, window } = sizingTmux("largest");
    const b = broker({ ...tmux, getWindowLocalOption: async (...args) => { await held; return tmux.getWindowLocalOption!(...args); } });
    const a = makeSub();
    const attached = b.attach(a);
    await new Promise((r) => setTimeout(r, 20));
    const disposed = b.dispose();
    release();
    await Promise.all([attached, disposed]);
    expect(a.closed[0]?.code).toBe(1011);
    expect(calls).toEqual([]);
    expect(window).toEqual({ own: "largest", recorded: "" });
  });

  it("a broker disposed while it records the pin finishes the pin, then gives it back before eviction", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const { tmux, calls, window } = sizingTmux("largest");
    const b = broker({
      ...tmux,
      setWindowOption: async (target, option, value) => { if (option !== "window-size") await held; return tmux.setWindowOption(target, option, value); },
    }, () => calls.push("empty"));
    const a = makeSub();
    const attached = b.attach(a);
    await new Promise((r) => setTimeout(r, 20));
    const disposed = b.dispose();
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toEqual([]); // eviction waits for the open and its give-back
    release();
    await Promise.all([attached, disposed]);
    expect(a.closed[0]?.code).toBe(1011);
    expect(calls.at(-1)).toBe("empty");
    expect(window).toEqual({ own: "largest", recorded: "" });
  });
});

// ---- the pane's size, told to a viewer that asked for it ---------------------

describe("pane size for a viewer that asked (geometry)", () => {
  type SizedSub = FakeSub & { sizes: Array<[number, number]>; order: string[] };
  function makeSizedSub(): SizedSub {
    const sub = makeSub();
    const sizes: Array<[number, number]> = [];
    const order: string[] = [];
    return {
      ...sub,
      sizes,
      order,
      send: (d: string) => { sub.received.push(d); order.push("output"); },
      geometry: (cols: number, rows: number) => { sizes.push([cols, rows]); order.push(`size ${cols}x${rows}`); },
    };
  }

  it("is told the size once at join, before the history replay and the screen", async () => {
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({
      capturePaneScreen: async () => "screen",
      getPaneCursorPosition: async () => ({ x: 0, y: 0, width: 132, height: 41 }),
    }), { pollMs: 10 }));
    const first = makeSub();
    await broker.attach(first);
    fs.appendFileSync(broker.pipeOutputPath!, "plain history\n");
    await vi.waitFor(() => expect(first.received.join("")).toContain("plain history"), { timeout: 1000 });

    const sized = makeSizedSub();
    await broker.attach(sized);
    expect(sized.order).toEqual(["size 132x41", "output", "output"]);
    expect(sized.received[0]).toBe("plain history\n");
  });

  it("a viewer that didn't ask gets no size, and the liveness tick reads no size for it", async () => {
    const getPaneCursorPosition = vi.fn(async () => ({ x: 0, y: 0, width: 132, height: 41 }));
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({ getPaneCursorPosition }), { pollMs: 10, livenessMs: 10 }));
    await broker.attach(makeSub());
    await new Promise((r) => setTimeout(r, 80));
    expect(getPaneCursorPosition).toHaveBeenCalledOnce(); // the seed's own cursor read, as before
  });

  it("a size change is sent once, on the liveness tick", async () => {
    let size = { x: 0, y: 0, width: 80, height: 24 };
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({ getPaneCursorPosition: async () => size }), {
      pollMs: 10, livenessMs: 10,
    }));
    const sized = makeSizedSub();
    await broker.attach(sized);
    await new Promise((r) => setTimeout(r, 50));
    expect(sized.sizes).toEqual([[80, 24]]);

    size = { x: 3, y: 2, width: 100, height: 30 };
    await vi.waitFor(() => expect(sized.sizes).toEqual([[80, 24], [100, 30]]), { timeout: 1000 });
    await new Promise((r) => setTimeout(r, 50));
    expect(sized.sizes).toEqual([[80, 24], [100, 30]]);
  });

  it("after a size change, each live viewer that follows the size gets the screen again, once, after it's told the size", async () => {
    // The agent redraws for the new size while the viewer's grid still has the old one; without a fresh screen that stays garbled.
    let size = { x: 0, y: 0, width: 80, height: 24 };
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({
      capturePaneScreen: async () => `SCREEN ${size.width}x${size.height}`,
      getPaneCursorPosition: async () => size,
    }), { pollMs: 10, livenessMs: 10 }));
    const sized = makeSizedSub();
    const plain = makeSub();
    await broker.attach(sized);
    await broker.attach(plain);
    size = { x: 3, y: 2, width: 117, height: 28 };
    await vi.waitFor(() => expect(sized.received.some((d) => d.includes("SCREEN 117x28"))).toBe(true), { timeout: 2000 });
    const seed = sized.received.find((d) => d.includes("SCREEN 117x28"))!;
    expect(seed).toContain("\x1b[2J");
    expect(sized.order.indexOf("size 117x28")).toBeGreaterThanOrEqual(0);
    expect(sized.order.lastIndexOf("output")).toBeGreaterThan(sized.order.indexOf("size 117x28"));
    await new Promise((r) => setTimeout(r, 600));
    expect(sized.received.filter((d) => d.includes("SCREEN 117x28"))).toHaveLength(1);
    expect(sized.sizes).toEqual([[80, 24], [117, 28]]);
    // A viewer that doesn't follow the size keeps its own grid: no new screen for it.
    expect(plain.received.some((d) => d.includes("SCREEN 117x28"))).toBe(false);
  });

  it("the screen comes again only once the agent's redraw is over: not while the pane is still writing", async () => {
    // A capture taken mid-redraw leaves out what the agent writes during the repaint (the viewer is out of the fanout then), so the
    // viewer would keep a garbled screen: the repaint waits for the output to go quiet.
    let size = { x: 0, y: 0, width: 80, height: 24 };
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({
      capturePaneScreen: async () => `SCREEN ${size.width}x${size.height}`,
      getPaneCursorPosition: async () => size,
    }), { pollMs: 10, livenessMs: 10 }));
    const sized = makeSizedSub();
    await broker.attach(sized);
    size = { x: 3, y: 2, width: 117, height: 28 };
    await vi.waitFor(() => expect(sized.sizes).toEqual([[80, 24], [117, 28]]), { timeout: 1000 });
    // The agent redraws for ~800 ms after the resize.
    let lastWrite = 0;
    for (let i = 0; i < 16; i++) { fs.appendFileSync(broker.pipeOutputPath!, `redraw ${i}\n`); lastWrite = Date.now(); await new Promise((r) => setTimeout(r, 50)); }
    let seededAt = 0;
    await vi.waitFor(() => { const hit = sized.received.some((d) => d.includes("SCREEN 117x28")); if (hit && !seededAt) seededAt = Date.now(); expect(hit).toBe(true); }, { timeout: 2000, interval: 10 });
    expect(seededAt - lastWrite).toBeGreaterThanOrEqual(100);
    expect(sized.received.join("")).toContain("redraw 15");
  });

  it("an agent that never goes quiet still gets its viewers the screen again, within a few seconds of the size change", async () => {
    let size = { x: 0, y: 0, width: 80, height: 24 };
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({
      capturePaneScreen: async () => `SCREEN ${size.width}x${size.height}`,
      getPaneCursorPosition: async () => size,
    }), { pollMs: 10, livenessMs: 10 }));
    const sized = makeSizedSub();
    await broker.attach(sized);
    size = { x: 3, y: 2, width: 117, height: 28 };
    const changed = Date.now();
    let writing = true;
    const writer = (async () => { while (writing) { fs.appendFileSync(broker.pipeOutputPath!, "tick\n"); await new Promise((r) => setTimeout(r, 40)); } })();
    try {
      await vi.waitFor(() => expect(sized.received.some((d) => d.includes("SCREEN 117x28"))).toBe(true), { timeout: 5000, interval: 20 });
      expect(Date.now() - changed).toBeLessThan(4500);
    } finally { writing = false; await writer; }
  }, 10000);

  it("a repaint forced by the deadline while the agent still writes gets one more once it goes quiet, and no chain after that", async () => {
    let size = { x: 0, y: 0, width: 80, height: 24 };
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({
      capturePaneScreen: async () => `SCREEN ${size.width}x${size.height}`,
      getPaneCursorPosition: async () => size,
    }), { pollMs: 10, livenessMs: 10 }));
    const sized = makeSizedSub();
    await broker.attach(sized);
    size = { x: 3, y: 2, width: 117, height: 28 };
    const seeds = () => sized.received.filter((d) => d.includes("SCREEN 117x28")).length;
    // Writing past the 3 s deadline, then quiet: the forced repaint, then its follow-up after the quiet.
    let writing = true, lastWrite = 0;
    const writer = (async () => { while (writing) { fs.appendFileSync(broker.pipeOutputPath!, "tick\n"); lastWrite = Date.now(); await new Promise((r) => setTimeout(r, 40)); } })();
    try {
      await vi.waitFor(() => expect(seeds()).toBe(1), { timeout: 5000, interval: 20 });
      await new Promise((r) => setTimeout(r, 400));
    } finally { writing = false; await writer; }
    await vi.waitFor(() => expect(seeds()).toBe(2), { timeout: 2000, interval: 20 });
    expect(Date.now() - lastWrite).toBeGreaterThanOrEqual(100);
    await new Promise((r) => setTimeout(r, 800));
    expect(seeds()).toBe(2);
  }, 12000);

  it("an agent that never goes quiet gets the forced repaint and one follow-up, never a repaint every few seconds", async () => {
    let size = { x: 0, y: 0, width: 80, height: 24 };
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({
      capturePaneScreen: async () => `SCREEN ${size.width}x${size.height}`,
      getPaneCursorPosition: async () => size,
    }), { pollMs: 10, livenessMs: 10 }));
    const sized = makeSizedSub();
    await broker.attach(sized);
    size = { x: 3, y: 2, width: 117, height: 28 };
    let writing = true;
    const writer = (async () => { while (writing) { fs.appendFileSync(broker.pipeOutputPath!, "tick\n"); await new Promise((r) => setTimeout(r, 40)); } })();
    try {
      await new Promise((r) => setTimeout(r, 8000));
      expect(sized.received.filter((d) => d.includes("SCREEN 117x28")).length).toBe(2);
    } finally { writing = false; await writer; }
  }, 15000);

  it("a viewer scrolled back is told the new size but keeps its window: no screen until it returns to live", async () => {
    let size = { x: 0, y: 0, width: 80, height: 24 };
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({
      capturePaneScreen: async () => `SCREEN ${size.width}x${size.height}`,
      capturePaneContent: async () => Array.from({ length: 60 }, (_, i) => `old ${i}`).join("\n"),
      getPaneCursorPosition: async () => size,
    }), { pollMs: 10, livenessMs: 10 }));
    const sized = makeSizedSub();
    await broker.attach(sized);
    await broker.scroll(sized, 5);
    size = { x: 3, y: 2, width: 117, height: 28 };
    await vi.waitFor(() => expect(sized.sizes).toEqual([[80, 24], [117, 28]]), { timeout: 2000 });
    await new Promise((r) => setTimeout(r, 600));
    expect(sized.received.some((d) => d.includes("SCREEN 117x28"))).toBe(false);
    await broker.scroll(sized, 0);
    expect(sized.received.some((d) => d.includes("SCREEN 117x28"))).toBe(true);
  });

  it("an unreadable size sends nothing and keeps the viewer attached", async () => {
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({
      capturePaneScreen: async () => "screen",
      getPaneCursorPosition: async () => { throw new Error("tmux unavailable"); },
    }), { pollMs: 10, livenessMs: 10 }));
    const sized = makeSizedSub();
    await broker.attach(sized);
    await new Promise((r) => setTimeout(r, 50));
    expect(sized.sizes).toEqual([]);
    expect(sized.closed).toEqual([]);
    expect(broker.subscriberCount).toBe(1);
    expect(sized.received.join("")).toContain("screen");
  });

  it("with fixed geometry on, the size told is the pinned 90x27", async () => {
    let size = { width: 200, height: 50 };
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({
      readWindow: async () => ({ id: "@2", userOption: "" }),
      getWindowLocalOption: async () => null,
      resizeWindow: async (_target: string, cols: number, rows: number) => { size = { width: cols, height: rows }; return { ok: true }; },
      getPaneCursorPosition: async () => ({ x: 0, y: 0, ...size }),
    }), { fixedGeometry: true, pollMs: 10 }));
    const sized = makeSizedSub();
    await broker.attach(sized);
    expect(sized.sizes).toEqual([[90, 27]]);
  });

  it("a viewer that leaves and rejoins is told the size again", async () => {
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({
      getPaneCursorPosition: async () => ({ x: 0, y: 0, width: 80, height: 24 }),
    }), { pollMs: 10 }));
    await broker.attach(makeSub()); // keeps the broker alive across the detach
    const sized = makeSizedSub();
    await broker.attach(sized);
    broker.detach(sized);
    await broker.attach(sized);
    expect(sized.sizes).toEqual([[80, 24], [80, 24]]);
  });

  it("a viewer that leaves while scrolling back to live is told nothing more, neither a size nor the screen", async () => {
    let hold: Promise<void> | null = null;
    let release = () => {};
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({
      capturePaneScreen: async () => { if (hold) await hold; return "screen"; },
      getPaneCursorPosition: async () => ({ x: 0, y: 0, width: 80, height: 24 }),
    }), { pollMs: 10 }));
    await broker.attach(makeSub()); // keeps the broker alive across the detach
    const sized = makeSizedSub();
    await broker.attach(sized);
    await broker.scroll(sized, 5);
    hold = new Promise((r) => { release = r; });
    const back = broker.scroll(sized, 0); // the repaint waits on tmux
    broker.detach(sized);
    const told = sized.order.length;
    release();
    await back;
    expect(sized.order.length).toBe(told);
    expect(sized.sizes).toEqual([[80, 24]]);
  });
});

describe("a fit's sizes: nothing in between (each size costs the agent a redraw)", () => {
  /** A window @1 modelled the way tmux sizes it: a resize fixes it at that size; with its own window-size unset it follows a client that
   *  sizes it (not ignore-size, not read-only), unless window-size manual is set globally. The resizes and option writes, in order. */
  function windowTmux(clients: Array<{ name: string; focused: boolean; activity: number; width: number; height: number; control: boolean; readonly: boolean; ignoreSize: boolean }>, globalManual = false) {
    const opts = new Map<string, string>(); let own: string | null = null; let size = { w: 150, h: 45 };
    const events: string[] = [];
    const follow = () => { const c = clients.find((x) => !x.ignoreSize && !x.readonly && x.height > 0); if (own === null && !globalManual && c) size = { w: c.width, h: c.height }; };
    const tmux = makeTmux({
      readWindow: async (_t: string, o: string) => ({ id: "@1", userOption: opts.get(o) ?? "" }),
      getWindowLocalOption: async (_t: string, o: string) => (o === "window-size" ? own : null),
      setWindowOption: async (_t: string, o: string, v: string) => { if (o === "window-size") { own = v; events.push(`window-size ${v}`); } else opts.set(o, v); return { ok: true as const }; },
      restoreWindowOption: async (_t: string, o: string, v: string | null) => { if (o === "window-size") { own = v; events.push(`window-size ${v ?? "unset"}`); follow(); } else if (v === null) opts.delete(o); else opts.set(o, v); return { ok: true as const }; },
      resizeWindow: async (_w: string, c: number, r: number) => { size = { w: c, h: r }; own = "manual"; events.push(`resize ${c}x${r}`); return { ok: true as const }; },
      getPaneCursorPosition: async () => ({ x: 0, y: 0, width: size.w, height: size.h }),
      listSizingClients: async () => clients,
    } as Partial<BrokerTmux>);
    return { tmux, events, size: () => `${size.w}x${size.h}`, own: () => own };
  }
  const desk = { name: "/dev/pts/1", focused: false, activity: 0, width: 110, height: 35, control: false, readonly: false, ignoreSize: false };
  const fitThenRelease = async (w: ReturnType<typeof windowTmux>) => {
    const b = track(new TerminalSessionBroker("dev@rig", w.tmux, { pollMs: 10 }));
    const phone = { ...makeSub(), geometry: () => {}, fit: () => {} };
    await b.attach(phone);
    expect(await b.fitTo(phone, 46, 30, "an iPhone")).toBe(true);
    w.events.length = 0;
    expect(await b.releaseFit(phone, "released")).toBe(true);
  };

  it("a fit resizes the window before it fixes it, so the agent never sees tmux's default size on the way", async () => {
    const w = windowTmux([desk]);
    const b = track(new TerminalSessionBroker("dev@rig", w.tmux, { pollMs: 10 }));
    const phone = { ...makeSub(), geometry: () => {}, fit: () => {} };
    await b.attach(phone);
    expect(await b.fitTo(phone, 46, 30, "an iPhone")).toBe(true);
    expect(w.events.indexOf("resize 46x30")).toBeGreaterThanOrEqual(0);
    expect(w.events.indexOf("resize 46x30")).toBeLessThan(w.events.indexOf("window-size manual"));
  });

  it("a fit tells viewers the new size at once, not on the next liveness tick, and then gives them the screen again", async () => {
    const w = windowTmux([desk]);
    w.tmux.capturePaneScreen = async () => "screen";
    const b = track(new TerminalSessionBroker("dev@rig", w.tmux, { pollMs: 10, livenessMs: 60_000 }));
    const sizes: Array<[number, number]> = [];
    const received: string[] = [];
    const phone = { ...makeSub(), send: (d: string) => { received.push(d); }, geometry: (c: number, r: number) => { sizes.push([c, r]); }, fit: () => {} };
    await b.attach(phone);
    expect(sizes).toEqual([[150, 45]]);
    const before = received.length;
    expect(await b.fitTo(phone, 46, 30, "an iPhone")).toBe(true);
    await vi.waitFor(() => expect(sizes).toEqual([[150, 45], [46, 30]]), { timeout: 200 });
    await vi.waitFor(() => expect(received.slice(before).some((d) => d.includes("\x1b[2J"))).toBe(true), { timeout: 1500 });
  });

  it("the give-back leaves the window to an attached client that sizes it: no resize to the size from before the fit", async () => {
    const w = windowTmux([desk]);
    await fitThenRelease(w);
    expect(w.events).toEqual(["window-size unset"]);
    expect(w.size()).toBe("110x35");
  });

  it("when nothing resizes it (no client that sizes it, or window-size manual set globally), the size from before the fit goes back", async () => {
    for (const [clients, globalManual] of [[[], false], [[{ ...desk, ignoreSize: true }], false], [[{ ...desk, height: 0, control: true }], false], [[desk], true]] as const) {
      const w = windowTmux([...clients], globalManual);
      await fitThenRelease(w);
      expect(w.events, JSON.stringify({ clients, globalManual })).toEqual(["window-size unset", "resize 150x45", "window-size unset"]);
      expect(w.size()).toBe("150x45"); expect(w.own()).toBe(null);
    }
  });
});
