import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TranscriptStore } from "../src/domain/transcript-store.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { startTranscriptRotation, clearAllTranscriptRotationsForTest, getLastCaptureAt, getLastCheckedAt, getTranscriptCaptureStats, windowSnapshot } from "../src/domain/transcript-rotation.js";

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "adaptive-capture-")); vi.useFakeTimers(); });
afterEach(async () => { clearAllTranscriptRotationsForTest(); await vi.advanceTimersByTimeAsync(2000); vi.useRealTimers(); fs.rmSync(root, { recursive: true, force: true }); });

function fixture() {
  let hint = 1;
  let text = "first\n";
  const adapter = {
    capturePaneContent: vi.fn(async () => text),
    readAllSessionWindowActivity: vi.fn(async () => new Map([["seat", hint], ["other", hint]])),
  };
  return { adapter, activity: (value: number, content: string) => { hint = value; text = content; } };
}

/** Output every second: the hint is the current second, so every due tick captures (an active seat). */
function moving(adapter: { readAllSessionWindowActivity: ReturnType<typeof vi.fn> }) {
  adapter.readAllSessionWindowActivity.mockImplementation(async () => {
    const now = Math.floor(Date.now() / 1000);
    return new Map([["seat", now], ["other", now]]);
  });
}

function start(adapter: object, session = "seat", resolve?: () => { lines: number; pollIntervalMs: number }) {
  const file = path.join(root, session);
  startTranscriptRotation(adapter as TmuxAdapter, session, file, { lines: 1000, pollIntervalMs: 2000 }, resolve);
  return file;
}

describe("adaptive capture", () => {
  it("backs off unchanged output, shares hints across seats, and reconciles without a changed hint", async () => {
    const { adapter, activity } = fixture();
    const options = () => ({ lines: 1000, pollIntervalMs: 2000 });
    const file = start(adapter, "seat", options); start(adapter, "other", options);
    await vi.advanceTimersByTimeAsync(9_000);
    // No output since the first capture: idle ticks at 2, 5 and 8s are checks, not captures.
    expect(adapter.capturePaneContent).toHaveBeenCalledTimes(2);
    expect(adapter.readAllSessionWindowActivity).toHaveBeenCalledTimes(10);
    expect(getTranscriptCaptureStats().idleSeats).toBe(2);
    expect(getLastCaptureAt("seat")).toBe(Date.now() - 9_000);
    expect(Date.now() - getLastCheckedAt("seat")!).toBe(1000);
    // A change with no activity and no key move (the mock moves neither) lands with the full read every 10 s.
    activity(1, "same-second output not reflected by the hint\n");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fs.readFileSync(file, "utf8")).toBe("same-second output not reflected by the hint\n");
  });

  it("returns to active cadence on an activity hint and preserves boundary headers", async () => {
    const { adapter, activity } = fixture();
    const file = path.join(root, "seat");
    fs.writeFileSync(file, "--- SESSION BOUNDARY: fixture\nfirst\n");
    start(adapter);
    await vi.advanceTimersByTimeAsync(8000);
    activity(2, "burst αβ\nlast line\n");
    await vi.advanceTimersByTimeAsync(2000);
    expect(fs.readFileSync(file, "utf8")).toBe("--- SESSION BOUNDARY: fixture\nburst αβ\nlast line\n");
    expect(getTranscriptCaptureStats().idleSeats).toBe(0);
  });

  it("does not infer idle when hints are missing or unavailable", async () => {
    const { adapter } = fixture();
    adapter.readAllSessionWindowActivity.mockResolvedValue(new Map());
    start(adapter);
    await vi.advanceTimersByTimeAsync(8000);
    expect(adapter.capturePaneContent).toHaveBeenCalledTimes(5);
    expect(getTranscriptCaptureStats().idleSeats).toBe(0);
  });

  it("restores configured cadence when an established idle hint becomes unavailable", async () => {
    const { adapter } = fixture();
    start(adapter, "seat", () => ({ lines: 1000, pollIntervalMs: 2000 }));
    await vi.advanceTimersByTimeAsync(6000);
    const captures = adapter.capturePaneContent.mock.calls.length;
    adapter.readAllSessionWindowActivity.mockResolvedValue(new Map());
    await vi.advanceTimersByTimeAsync(1000);
    expect(adapter.capturePaneContent).toHaveBeenCalledTimes(captures + 1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(adapter.capturePaneContent).toHaveBeenCalledTimes(captures + 1);
    expect(getTranscriptCaptureStats().idleSeats).toBe(0);
  });

  it("falls back to full captures without overlapping probes while a shared hint read is stalled", async () => {
    const { adapter } = fixture();
    let release!: (value: Map<string, number>) => void;
    adapter.readAllSessionWindowActivity.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    start(adapter); start(adapter, "other");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(adapter.readAllSessionWindowActivity).toHaveBeenCalledTimes(1);
    // Both seats keep capturing at configured cadence after the 1s hint deadline.
    expect(adapter.capturePaneContent).toHaveBeenCalledTimes(12);
    expect(getTranscriptCaptureStats().idleSeats).toBe(0);
    release(new Map([["seat", 1], ["other", 1]]));
    await vi.advanceTimersByTimeAsync(2000);
    expect(adapter.readAllSessionWindowActivity).toHaveBeenCalledTimes(2);
    expect(adapter.capturePaneContent).toHaveBeenCalledTimes(14);
  });

  it("applies live intervals and line counts while keeping pending captures exclusive", async () => {
    const { adapter } = fixture(); moving(adapter);
    let options = { lines: 1000, pollIntervalMs: 2000 };
    start(adapter, "seat", () => options);
    await vi.advanceTimersByTimeAsync(6000);
    options = { lines: 40, pollIntervalMs: 1000 };
    await vi.advanceTimersByTimeAsync(1000);
    expect(adapter.capturePaneContent).toHaveBeenLastCalledWith("seat", 40);
    expect(getTranscriptCaptureStats().activeIntervalMs).toBe(1000);
    let release!: (value: string) => void;
    adapter.capturePaneContent.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    await vi.advanceTimersByTimeAsync(2000);
    const count = adapter.capturePaneContent.mock.calls.length;
    options = { lines: 20, pollIntervalMs: 2000 };
    await vi.advanceTimersByTimeAsync(10_000);
    expect(adapter.capturePaneContent).toHaveBeenCalledTimes(count);
    release("last\n");
    await vi.advanceTimersByTimeAsync(2000);
    expect(adapter.capturePaneContent).toHaveBeenLastCalledWith("seat", 20);
  });

  it("keeps the idle ceiling below transcript staleness with slow activity hints", async () => {
    const { adapter } = fixture();
    adapter.readAllSessionWindowActivity.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 900));
      return new Map([["seat", 1]]);
    });
    adapter.capturePaneContent.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1300));
      return "unchanged\n";
    });
    start(adapter, "seat", () => ({ lines: 1000, pollIntervalMs: 2000 }));
    await vi.advanceTimersByTimeAsync(8000);
    expect(getTranscriptCaptureStats().idleSeats).toBe(1);
    expect(getTranscriptCaptureStats().maxIdleIntervalMs).toBe(3000);
    // Includes tick spacing, a slow hint and capture, after backoff reaches its ceiling.
    for (let n = 0; n < 250; n++) {
      await vi.advanceTimersByTimeAsync(100);
      expect(Date.now() - Math.max(getLastCaptureAt("seat")!, getLastCheckedAt("seat") ?? 0)).toBeLessThan(10_000);
    }
  });

  it("keeps actual ingest health fresh when one ordinary idle capture takes 4.2s", async () => {
    const { adapter } = fixture();
    let calls = 0;
    adapter.capturePaneContent.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, ++calls === 5 ? 4200 : 10));
      return "unchanged\n";
    });
    const store = new TranscriptStore({ transcriptsRoot: root });
    const file = store.getTranscriptPath("rig", "seat");
    startTranscriptRotation(adapter as TmuxAdapter, "seat", file, { lines: 1000, pollIntervalMs: 2000 }, () => ({ lines: 1000, pollIntervalMs: 2000 }));
    await vi.advanceTimersByTimeAsync(8000);
    for (let n = 0; n < 300; n++) {
      await vi.advanceTimersByTimeAsync(100);
      expect(store.getIngestHealth("rig", "seat").state).toBe("live");
    }
  });

  it("does not refresh or overlap a capture that outlives its deadline", async () => {
    const { adapter } = fixture(); moving(adapter);
    start(adapter, "seat", () => ({ lines: 1000, pollIntervalMs: 2000 }));
    await vi.advanceTimersByTimeAsync(0);
    const first = getLastCaptureAt("seat");
    let release!: (value: string) => void;
    adapter.capturePaneContent.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    await vi.advanceTimersByTimeAsync(2000);
    const count = adapter.capturePaneContent.mock.calls.length;
    try {
      await vi.advanceTimersByTimeAsync(12_000);
      expect(getLastCaptureAt("seat")).toBe(first);
      expect(adapter.capturePaneContent).toHaveBeenCalledTimes(count);
      expect(getTranscriptCaptureStats().failures).toBe(1);
    } finally {
      release("late output must not persist\n");
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(fs.readFileSync(path.join(root, "seat"), "utf8")).toBe("first\n");
    expect(getLastCaptureAt("seat")).toBe(first);
    await vi.advanceTimersByTimeAsync(1000);
    expect(adapter.capturePaneContent.mock.calls.length).toBeGreaterThan(count);
    expect(getLastCaptureAt("seat")).toBeGreaterThan(first!);
  });

  it("retains active tick cadence despite nonzero capture duration and a normal stop", async () => {
    const { adapter, activity } = fixture();
    adapter.readAllSessionWindowActivity.mockImplementation(async () => new Map([["seat", Date.now()]]));
    const starts: number[] = [];
    const began = Date.now();
    adapter.capturePaneContent.mockImplementation(async () => {
      starts.push(Date.now() - began);
      const content = starts.at(-1)! >= 3100 ? "last output\n" : "first\n";
      await new Promise((resolve) => setTimeout(resolve, 100));
      return content;
    });
    const file = start(adapter, "seat", () => ({ lines: 1000, pollIntervalMs: 2000 }));
    await vi.advanceTimersByTimeAsync(3100);
    activity(2, "last output\n");
    await vi.advanceTimersByTimeAsync(1100);
    clearAllTranscriptRotationsForTest();
    expect(starts).toEqual([0, 2000, 4000]);
    expect(fs.readFileSync(file, "utf8")).toBe("last output\n");
  });

  it("reports UTF8 byte cost and failures without manufacturing capture freshness", async () => {
    const { adapter, activity } = fixture(); activity(1, "α\n"); moving(adapter);
    start(adapter); await vi.advanceTimersByTimeAsync(0);
    const first = getLastCaptureAt("seat");
    adapter.capturePaneContent.mockResolvedValueOnce(null as never);
    await vi.advanceTimersByTimeAsync(2000);
    expect(getLastCaptureAt("seat")).toBe(first);
    expect(getTranscriptCaptureStats()).toMatchObject({ captures: 2, failures: 1, capturedBytes: 3 });
  });
});

describe("the window listing at a tick that reads a millisecond early", () => {
  it("captures output written since the last listing on its due tick", async () => {
    vi.setSystemTime(1_800_000_000_000);
    let text = "first\n", hint = Math.floor(Date.now() / 1000) - 5;
    const adapter = { capturePaneContent: vi.fn(async () => text), readAllSessionWindowActivity: vi.fn(async () => new Map([["seat", hint]])) };
    const file = start(adapter, "seat", () => ({ lines: 1000, pollIntervalMs: 2000 }));
    await vi.advanceTimersByTimeAsync(1000);
    text = "first\nsecond\n"; hint = Math.floor(Date.now() / 1000);
    // A 1000 ms timer often reads 999 ms on the wall clock: the tick at 2 s must still take its own listing.
    vi.setSystemTime(Date.now() - 1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fs.readFileSync(file, "utf8")).toBe("first\nsecond\n");
  });
});

describe("a window listing another reader started before a due tick", () => {
  /** One idle seat whose hint is older than its first capture, so only a changed hint makes a due tick capture. */
  function idleSeat() {
    vi.setSystemTime(1_800_000_000_000);
    const state = { text: "first\n", hint: Math.floor(Date.now() / 1000) - 5, listingMs: 0 };
    const adapter = {
      capturePaneContent: vi.fn(async () => state.text),
      readAllSessionWindowActivity: vi.fn(async () => {
        const listed = new Map([["seat", state.hint], ["other", state.hint]]);
        if (state.listingMs) await new Promise((resolve) => setTimeout(resolve, state.listingMs));
        return listed;
      }),
    };
    const options = () => ({ lines: 1000, pollIntervalMs: 2000 });
    const print = (text: string) => { state.text = text; state.hint = Math.floor(Date.now() / 1000); };
    return { state, adapter, options, print, file: start(adapter, "seat", options) };
  }

  it("doesn't hide output written after it: the due tick takes its own", async () => {
    const { adapter, options, print, file } = idleSeat();
    await vi.advanceTimersByTimeAsync(1600);
    start(adapter, "other", options); // its first tick lists the windows at 1.6 s
    await vi.advanceTimersByTimeAsync(100);
    print("first\nsecond\n");
    await vi.advanceTimersByTimeAsync(300);
    expect(fs.readFileSync(file, "utf8")).toBe("first\nsecond\n");
  });

  it("is waited for while it runs, then the due ticks share one new listing: one at a time, and idle seats still skip", async () => {
    const { state, adapter, options, print, file } = idleSeat();
    start(adapter, "other", options);
    await vi.advanceTimersByTimeAsync(1990);
    const captures = adapter.capturePaneContent.mock.calls.length, listings = adapter.readAllSessionWindowActivity.mock.calls.length;
    state.listingMs = 50;
    void windowSnapshot(adapter as unknown as TmuxAdapter, 1000, true); // runs from 1.99 s to 2.04 s, across the tick at 2 s
    await vi.advanceTimersByTimeAsync(20);
    expect(adapter.readAllSessionWindowActivity).toHaveBeenCalledTimes(listings + 1);
    await vi.advanceTimersByTimeAsync(100);
    expect(adapter.readAllSessionWindowActivity).toHaveBeenCalledTimes(listings + 2);
    expect(adapter.capturePaneContent).toHaveBeenCalledTimes(captures);
    expect(getTranscriptCaptureStats().idleSeats).toBe(2);
    print("first\nsecond\n");
    await vi.advanceTimersByTimeAsync(2000);
    expect(fs.readFileSync(file, "utf8")).toBe("first\nsecond\n");
  });

  it("never makes a seat skip that became due while it waited for one", async () => {
    const { state, adapter, options, print } = idleSeat();
    await vi.advanceTimersByTimeAsync(600);
    // Every second, started at 0.6 s: not yet due at the shared tick at 1 s, due from 1.1 s.
    const file = start(adapter, "other", () => ({ ...options(), pollIntervalMs: 1000 }));
    await vi.advanceTimersByTimeAsync(390);
    state.listingMs = 150;
    void windowSnapshot(adapter as unknown as TmuxAdapter, 1000, true); // from 0.99 s to 1.14 s
    await vi.advanceTimersByTimeAsync(5);
    print("first\nsecond\n");
    await vi.advanceTimersByTimeAsync(155);
    expect(fs.readFileSync(file, "utf8")).toBe("first\nsecond\n");
  });

  it("costs a due tick one hint deadline at most, with the new listing after it", async () => {
    const { state, adapter, print, file } = idleSeat();
    await vi.advanceTimersByTimeAsync(1950);
    state.listingMs = 900;
    void windowSnapshot(adapter as unknown as TmuxAdapter, 1000, true); // to 2.85 s; the one after it, to 3.75 s
    print("first\nsecond\n");
    await vi.advanceTimersByTimeAsync(1100); // 3.05 s: the tick at 2 s gave up waiting at 3 s and captured
    expect(fs.readFileSync(file, "utf8")).toBe("first\nsecond\n");
  });

  it.each([["busy", "idle"], ["idle", "busy"]])("keeps one capture batch when an idle seat wakes beside a due one (%s started first)", async (...order) => {
    vi.setSystemTime(1_800_000_000_000);
    const now = () => Math.floor(Date.now() / 1000);
    let idleHint = now() - 5;
    const adapter = {
      capturePaneContent: vi.fn(async () => "one\n"),
      capturePanesContent: vi.fn(async (names: string[]) => new Map(names.map((name) => [name, { text: "one\n", missing: false }]))),
      readAllSessionWindowActivity: vi.fn(async () => new Map([["busy", now()], ["idle", idleHint]])),
    };
    for (const seat of order) start(adapter, seat, () => ({ lines: 1000, pollIntervalMs: 2000 }));
    // The idle seat skips at 2 s and is next due at 6 s; the busy one is due at 4 s.
    await vi.advanceTimersByTimeAsync(3500);
    adapter.capturePaneContent.mockClear(); adapter.capturePanesContent.mockClear();
    idleHint = now();
    await vi.advanceTimersByTimeAsync(600);
    expect(adapter.capturePanesContent.mock.calls.map(([names]) => [...names].sort())).toEqual([["busy", "idle"]]);
    expect(adapter.capturePaneContent).not.toHaveBeenCalled();
  });

  it("is shared by seats that start a millisecond apart: one listing, one capture batch", async () => {
    vi.setSystemTime(1_800_000_000_000);
    const adapter = {
      capturePaneContent: vi.fn(async () => "one\n"),
      capturePanesContent: vi.fn(async (names: string[]) => new Map(names.map((name) => [name, { text: "one\n", missing: false }]))),
      readAllSessionWindowActivity: vi.fn(async () => new Map([["seat", 1], ["other", 1]])),
    };
    start(adapter, "seat");
    vi.setSystemTime(Date.now() + 1);
    start(adapter, "other");
    await vi.advanceTimersByTimeAsync(100);
    expect(adapter.readAllSessionWindowActivity).toHaveBeenCalledTimes(1);
    expect(adapter.capturePanesContent.mock.calls).toEqual([[["seat", "other"], 1000]]);
  });
});
