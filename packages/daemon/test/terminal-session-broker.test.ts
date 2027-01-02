import { describe, it, expect, vi, afterEach } from "vitest";
import * as fs from "node:fs";
import { spawnSync } from "node:child_process";
import {
  TerminalSessionBroker,
  TerminalBrokerRegistry,
  screenSnapshotEscape,
  cursorPositionEscape,
  type BrokerTmux,
  type TerminalSubscriber,
} from "../src/terminal/TerminalSessionBroker.js";
import { brokerCleanupSend } from "../src/terminal/talk-gate.js";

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
});

// ---- broker behavior --------------------------------------------------------

describe("TerminalSessionBroker", () => {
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

  // Talk's cleanup binds each key to the input still holding the refused line: inputIf runs its check and the write in one slot of the
  // pane's input queue. Another viewer's input queued while the check runs is written after the key, never between the check and the key;
  // a check that says no writes nothing.
  it("inputIf checks and writes in one input slot: input queued during the check lands after the key; a no writes nothing", async () => {
    const writes: string[] = [];
    const sendKeys = vi.fn(async (_s: string, keys: string[]) => { writes.push(keys.join(" ")); return { ok: true as const }; });
    const sendText = vi.fn(async (_s: string, text: string) => { writes.push(text); return { ok: true as const }; });
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({ sendKeys, sendText }), { pollMs: 10 }));
    let other: Promise<void> | undefined;
    const written = await broker.inputIf({ type: "keys", keys: ["C-e", "C-u"] }, async () => {
      other = broker.input({ type: "text", text: "/e" });
      await new Promise((r) => setTimeout(r, 5));
      return true;
    });
    await other;
    expect(written).toBe(true);
    expect(writes).toEqual(["C-e C-u", "/e"]);
    expect(await broker.inputIf({ type: "keys", keys: ["BSpace"] }, async () => false)).toBe(false);
    expect(writes).toEqual(["C-e C-u", "/e"]);
  });

  // Each write is recorded with the viewer it came from, so Talk's cleanup can tell that another viewer wrote to the pane after its mark,
  // whether or not that edit is on the screen yet.
  it("records who wrote: another viewer's write after a mark", async () => {
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux(), { pollMs: 10 }));
    const mark = broker.writeMark();
    await broker.input({ type: "text", text: "a" }, undefined, "viewer-a");
    expect(broker.foreignWriteSince("viewer-a", mark)).toBe(false);
    await broker.input({ type: "text", text: "b" }, undefined, "viewer-b");
    expect(broker.foreignWriteSince("viewer-a", mark)).toBe(true);
    expect(broker.foreignWriteSince("viewer-b", broker.writeMark())).toBe(false);
  });

  // A viewer that left while the key's check was reading: the broker is torn down by the time the check answers, so the key isn't written.
  it("inputIf writes nothing when the broker was torn down while its check was reading", async () => {
    const sent: string[][] = [];
    const broker = new TerminalSessionBroker("dev@rig", makeTmux({ sendKeys: async (_n, keys) => { sent.push(keys); return { ok: true }; } }), { pollMs: 10 });
    let answer!: (v: boolean) => void;
    const pending = broker.inputIf({ type: "keys", keys: ["C-u"] }, () => new Promise<boolean>((r) => { answer = r; }));
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    broker.dispose();
    answer(true);
    expect(await pending).toBe(false);
    expect(sent).toEqual([]);
  });

  // A write that failed after it may have reached the pane (inputIssued) is recorded as that writer's: cleanup can't read it as absent.
  it("records a write that failed after it may have reached the pane as that writer's", async () => {
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux({ sendText: async () => ({ ok: false, code: "tmux_deadline", inputIssued: true, message: "completion unknown" }) }), { pollMs: 10 }));
    const mark = broker.writeMark();
    await broker.input({ type: "text", text: "x" }, undefined, "viewer-b").catch(() => {});
    expect(broker.foreignWriteSince("viewer-a", mark)).toBe(true);
  });

  // The records stay small over a broker's life (writers that come and go), and dropping one never reads as "nobody else wrote".
  it("keeps a bounded set of writers' records; a mark from before a dropped writer's last write still says another viewer wrote", async () => {
    const broker = track(new TerminalSessionBroker("dev@rig", makeTmux(), { pollMs: 10 }));
    await broker.input({ type: "text", text: "a" }, undefined, "viewer-a");
    const mark = broker.writeMark();
    await broker.input({ type: "text", text: "b" }, undefined, "viewer-b");
    for (let i = 0; i < 40; i++) await broker.input({ type: "text", text: "." }, undefined, `passer-${i}`);
    expect((broker as unknown as { lane: { lastWrite: Map<string, number> } }).lane.lastWrite.size).toBeLessThanOrEqual(32);
    expect(broker.foreignWriteSince("viewer-a", mark)).toBe(true);
    // A writer that keeps writing keeps its record; a mark after every write says nobody else wrote.
    await broker.input({ type: "text", text: "c" }, undefined, "viewer-a");
    expect(broker.foreignWriteSince("viewer-a", broker.writeMark())).toBe(false);
  });

  // The session's input lane is kept only while a broker holds it or a write on it is still queued.
  it("drops a session's input lane once its last viewer left and nothing is queued on it", async () => {
    const registry = new TerminalBrokerRegistry(makeTmux(), { pollMs: 10 });
    const lanes = () => (registry as unknown as { lanes: Map<string, unknown> }).lanes;
    try {
      const a = makeSub();
      const broker = await registry.attach("dev@rig", a);
      expect(lanes().has("dev@rig")).toBe(true);
      broker.detach(a);
      await vi.waitFor(() => expect(lanes().has("dev@rig")).toBe(false));
    } finally { await registry.dispose().catch(() => {}); }
  });

  // Two replacements in a row: A leaves with slow input queued; B takes the lane, queues an image behind it and leaves too. When A's
  // input finishes, the lane still holds B's image, so it isn't dropped: C, the next viewer, gets the same lane, and its cleanup sees
  // the image and keeps it.
  it("keeps a lane while a later broker's write is still queued on it, across two replacements", async () => {
    let pane = "", inputInFlight = false, imageInFlight = false, releaseInput!: () => void, releaseImage!: () => void;
    const input = new Promise<void>((r) => { releaseInput = r; });
    const imageGate = new Promise<void>((r) => { releaseImage = r; });
    const tmux = makeTmux({
      sendText: async (_n, text) => { if (text === "slow") { inputInFlight = true; await input; } pane += text; return { ok: true }; },
      sendKeys: async (_n, keys) => { if (keys.includes("C-u")) pane = ""; return { ok: true }; },
    });
    const registry = new TerminalBrokerRegistry(tmux, { pollMs: 10 });
    const lane = (b: TerminalSessionBroker) => (b as unknown as { lane: unknown }).lane;
    try {
      const a = makeSub();
      const first = await registry.attach("dev@rig", a);
      const slowInput = first.input({ type: "text", text: "slow" }, undefined, "viewer-a");
      await vi.waitFor(() => expect(inputInFlight).toBe(true));
      first.detach(a);
      await vi.waitFor(() => expect(first.isTorndown).toBe(true));
      const b = makeSub();
      const second = await registry.attach("dev@rig", b);
      expect(lane(second)).toBe(lane(first));
      const image = second.writeInOrder("image-paste", async () => { imageInFlight = true; await imageGate; pane += "image.png "; });
      second.detach(b);
      await vi.waitFor(() => expect(second.isTorndown).toBe(true));
      // A's input finishes; B's image is still queued (and then in flight) on the lane.
      releaseInput();
      await slowInput;
      await vi.waitFor(() => expect(imageInFlight).toBe(true));
      const c = makeSub();
      const third = await registry.attach("dev@rig", c);
      expect(lane(third)).toBe(lane(first));
      const cleanup = brokerCleanupSend(third, "viewer-c", third.writeMark());
      releaseImage();
      await image;
      const answer = await cleanup(["C-e", "C-u"], async () => true);
      expect(pane).toContain("image.png");
      expect(answer).toBe("interrupted");
    } finally { releaseInput(); releaseImage(); await registry.dispose().catch(() => {}); }
  });

  // An image path queued behind slow input can outlive its broker: the last viewer leaves, and the next viewer gets a new broker. That
  // write is still the session's, in the session's input order: the next viewer's cleanup sees it and doesn't erase the path, whether
  // the path lands before the cleanup key is asked for or after.
  it.each(["before", "after"])("an image write queued when the last viewer left is kept by the next viewer's cleanup (it lands %s the key is asked for)", async (when) => {
    let pane = "", slowInFlight = false, release!: () => void;
    const slow = new Promise<void>((r) => { release = r; });
    const tmux = makeTmux({
      sendText: async (_n, text) => { if (text === "slow") { slowInFlight = true; await slow; } pane += text; return { ok: true }; },
      sendKeys: async (_n, keys) => { if (keys.includes("C-u")) pane = ""; return { ok: true }; },
    });
    const registry = new TerminalBrokerRegistry(tmux, { pollMs: 10 });
    try {
      const a = makeSub();
      const first = await registry.attach("dev@rig", a);
      const slowInput = first.input({ type: "text", text: "slow" }, undefined, "viewer-a");
      // The image is queued behind that slow write, which is in flight.
      await vi.waitFor(() => expect(slowInFlight).toBe(true));
      const image = first.writeInOrder("image-paste", async () => { pane += "image.png "; });
      first.detach(a);
      await vi.waitFor(() => expect(first.isTorndown).toBe(true));
      const b = makeSub();
      const next = await registry.attach("dev@rig", b);
      expect(next).not.toBe(first);
      // The next viewer's line begins (its mark) while the image is still queued.
      const cleanup = brokerCleanupSend(next, "viewer-b", next.writeMark());
      let sent: Promise<boolean | "interrupted"> | undefined;
      if (when === "after") sent = cleanup(["C-e", "C-u"], async () => true);
      release();
      await Promise.allSettled([slowInput, image]);
      sent ??= cleanup(["C-e", "C-u"], async () => true);
      const answer = await sent;
      expect(pane).toContain("image.png");
      expect(answer).toBe("interrupted");
    } finally { await registry.dispose().catch(() => {}); }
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
    await expect(broker.input({ type: "text", text: "unfinished" }, before)).rejects.toMatchObject({ cancelQueued: true, inputIssued: true });
    await expect(broker.input({ type: "keys", keys: ["Enter"] }, before)).rejects.toMatchObject({ code: "terminal_input_cancelled" });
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
describe("TerminalSessionBroker - per-subscriber scroll-back (OPR.0.4.0.39)", () => {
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
