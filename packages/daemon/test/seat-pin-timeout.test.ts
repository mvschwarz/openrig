// A2: the optional pin read gets its own 1500ms deadline, so a stalled tmux listing can
// never cost the status call its 5s CLI budget (SPEC Amendment A2, fleet-fixes/66).
// Deterministic: fake timers and a stubbed tmux exec, no real tmux anywhere.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TerminalService, type TerminalServiceDeps } from "../src/domain/terminal/terminal-service.js";

/** A stub tmux exec that hangs until its AbortSignal fires, recording the abort. */
function hangingExec() {
  const calls: Array<{ args: string[]; signal?: AbortSignal; abortedAt?: number }> = [];
  const exec = vi.fn((args: string[], options?: { signal?: AbortSignal }) =>
    new Promise<string>((_resolve, reject) => {
      const call = { args, signal: options?.signal };
      calls.push(call);
      options?.signal?.addEventListener("abort", () => {
        call.abortedAt = Date.now();
        reject(new Error(`tmux aborted: ${args[0]}`));
      }, { once: true });
      // No resolution path: a stalled listing never answers.
    }));
  return { exec, calls };
}

// One comparable writable client (100x30) on the seat session, and a window pinned at
// 100x29 with one status line: the tile computes 100x29, matching the pin (in-sync).
const CLIENT_LINE = "/dev/ttys001|4242|seat@rig|100|30|0|";
const WINDOW_LINE = "seat@rig|0|100|29|manual|1|100|29||";

/** A stub tmux exec answering immediately, keyed by the command's first word. */
function scriptedExec(answers: Record<string, string>) {
  const calls: Array<{ args: string[]; signal?: AbortSignal }> = [];
  const exec = vi.fn((args: string[], options?: { signal?: AbortSignal }) => {
    calls.push({ args, signal: options?.signal });
    return Promise.resolve(answers[args[0]!] ?? "");
  });
  return { exec, calls };
}

const deps = (tmuxExec: TerminalServiceDeps["tmuxExec"]): TerminalServiceDeps => ({
  resolveProvider: () => null, viewsStore: { get: () => null, list: () => [] },
  listRigSeats: () => null, listPodSeats: () => null, listRigNames: () => ["rig1"],
  listRigSeatsBatch: () => Promise.resolve(new Map([["rig1", [
    { canonicalSessionName: "seat@rig", attachmentType: "tmux", tmuxSession: "seat@rig" },
  ]]])),
  resolveHost: () => null, hasSession: () => true,
  tmuxExec,
} as unknown as TerminalServiceDeps);

describe("the pin read's own deadline (A2)", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("a stalled tmux read returns status with the timeout reason within the deadline", async () => {
    const { exec, calls } = hangingExec();
    const svc = new TerminalService(deps(exec));
    const settled = svc.status().then((r) => r, (e) => e);
    await vi.advanceTimersByTimeAsync(0); // let status() reach the deadline race and arm its timer
    let done = false;
    settled.then(() => { done = true; }, () => { done = true; });
    vi.advanceTimersByTime(1499);
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(false); // inside the deadline: status has not answered yet
    vi.advanceTimersByTime(1);
    const result = await settled as { pins?: unknown; pinsOmitted?: string; providers: unknown[] };
    expect(result.pins).toBeUndefined();
    expect(result.pinsOmitted).toBe("pin_read_timeout");
    expect(Array.isArray(result.providers)).toBe(true); // provider liveness still in the answer
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((call) => call.signal !== undefined)).toBe(true); // every tmux read carried the abort signal
  });

  it("the stub records the abort: the deadline ends the in-flight read, not just the await", async () => {
    const { exec, calls } = hangingExec();
    const svc = new TerminalService(deps(exec));
    const settled = svc.status().then((r) => r, (e) => e);
    await vi.advanceTimersByTimeAsync(0); // the deadline timer is armed before the clock moves
    vi.advanceTimersByTime(1500);
    await settled; // test 1 bounds this at the deadline; here the abort itself is the point
    const aborted = calls.filter((call) => call.abortedAt !== undefined);
    expect(aborted.length).toBeGreaterThan(0);
    // Every read the deadline found in flight was told to stop, not left running past it.
    expect(calls.every((call) => call.abortedAt !== undefined)).toBe(true);
  });

  it("a fast read still returns pins normally", async () => {
    const { exec, calls } = scriptedExec({ "list-clients": CLIENT_LINE, "list-windows": WINDOW_LINE });
    const svc = new TerminalService(deps(exec));
    const result = await svc.status() as { pins?: Array<{ session: string; state: string }>; pinsOmitted?: string; providers: unknown[] };
    expect(result.pinsOmitted).toBeUndefined();
    expect(Array.isArray(result.providers)).toBe(true);
    // The scripted window carries a pin of 100x29 with one matching writable tile: in-sync.
    expect(result.pins?.map((pin) => [pin.session, pin.state])).toEqual([["seat@rig", "in-sync"]]);
    expect(calls.every((call) => call.signal !== undefined)).toBe(true);
  });

  it("a failing read keeps today's caught-error behaviour: status answers, report omitted, no timeout reason", async () => {
    const exec = vi.fn(() => Promise.reject(new Error("tmux: no server running")));
    const svc = new TerminalService(deps(exec));
    const result = await svc.status() as { pins?: unknown; pinsOmitted?: string; providers: unknown[] };
    expect(result.pins).toBeUndefined();
    expect(result.pinsOmitted).toBeUndefined();
    expect(Array.isArray(result.providers)).toBe(true);
  });
});
