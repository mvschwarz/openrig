// A daemon whose default bind found no Tailscale address at start (an OS manager started it at boot, before Tailscale)
// adds the tailnet listener once an address appears, and a failed bind of it never ends the daemon.
import { describe, expect, it, vi } from "vitest";
import { watchForTailnet } from "../src/domain/tailnet-listener-watch.js";

function manualTimer() {
  const timers: Array<{ run: () => void; cleared: boolean; unref: () => void }> = [];
  return {
    timers,
    setInterval: (run: () => void) => { const timer = { run, cleared: false, unref: vi.fn() }; timers.push(timer); return timer; },
    clearInterval: (timer: { unref?: () => void }) => { (timer as { cleared: boolean }).cleared = true; },
  };
}

describe("the tailnet listener a daemon adds when Tailscale comes up after it started", () => {
  it("listens on the address once it appears, then stops looking", async () => {
    const clock = manualTimer();
    let address: string | null = null;
    const listen = vi.fn(async () => {});
    const log = vi.fn();
    const watch = watchForTailnet({ detect: () => address, listen, log, intervalMs: 30_000, ...clock });
    expect(clock.timers).toHaveLength(1);
    expect(clock.timers[0]!.unref).toHaveBeenCalled();
    await watch.tick();
    expect(listen).not.toHaveBeenCalled();
    address = "100.101.102.103";
    await watch.tick();
    expect(listen).toHaveBeenCalledWith("100.101.102.103");
    expect(clock.timers[0]!.cleared).toBe(true);
    await watch.tick();
    expect(listen).toHaveBeenCalledOnce();
    expect(log).not.toHaveBeenCalled();
  });

  it("a bind that fails is said once per reason and tried again, and never throws", async () => {
    const clock = manualTimer();
    const failures = [Object.assign(new Error("listen EADDRNOTAVAIL"), { code: "EADDRNOTAVAIL" }), Object.assign(new Error("listen EADDRNOTAVAIL"), { code: "EADDRNOTAVAIL" }), Object.assign(new Error("listen EADDRINUSE"), { code: "EADDRINUSE" })];
    const listen = vi.fn(async () => { const failure = failures.shift(); if (failure) throw failure; });
    const log = vi.fn();
    const watch = watchForTailnet({ detect: () => "100.64.0.9", listen, log, intervalMs: 30_000, ...clock });
    for (let i = 0; i < 3; i++) await expect(watch.tick()).resolves.toBeUndefined();
    expect(log.mock.calls.map((call) => String(call[0]))).toEqual([
      "[bind] The tailnet address 100.64.0.9 appeared, but its listener couldn't bind (EADDRNOTAVAIL); trying again every 30 s.",
      "[bind] The tailnet address 100.64.0.9 appeared, but its listener couldn't bind (EADDRINUSE); trying again every 30 s.",
    ]);
    expect(clock.timers[0]!.cleared).toBe(false);
    await watch.tick();
    expect(listen).toHaveBeenCalledTimes(4);
    expect(clock.timers[0]!.cleared).toBe(true);
  });

  it("one check at a time, a detection that throws reads as no address, and stop ends it", async () => {
    const clock = manualTimer();
    let release!: () => void;
    const listen = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    let throwing = true;
    const watch = watchForTailnet({ detect: () => { if (throwing) throw new Error("interfaces unreadable"); return "100.64.0.9"; }, listen, log: vi.fn(), ...clock });
    await watch.tick();
    expect(listen).not.toHaveBeenCalled();
    throwing = false;
    const first = watch.tick();
    await watch.tick();
    expect(listen).toHaveBeenCalledOnce();
    release();
    await first;
    const stopped = watchForTailnet({ detect: () => "100.64.0.9", listen, log: vi.fn(), ...clock });
    stopped.stop();
    await stopped.tick();
    expect(listen).toHaveBeenCalledOnce();
    expect(clock.timers[1]!.cleared).toBe(true);
  });
});
