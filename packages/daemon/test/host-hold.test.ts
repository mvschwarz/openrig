import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { HostHoldFile, hostHoldFromEnv, childProbe, childWatch, liveProbeCount, MAX_CHANGE_LOOKS, type ProbeSlot, type HoldProbe, type HoldWatch, MAX_CONTENT_BYTES, MAX_LIVE_PROBES, MAX_PROBE_DELAY_MS, type HostHold } from "../src/domain/host-hold.js";
import { RigDeliveryDrainStore } from "../src/domain/rig-delivery-drain.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { EventLoopMonitor } from "../src/domain/event-loop-monitor.js";

let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-hold-"));
  file = path.join(dir, "hold.json");
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe("the machine's own hold file", () => {
  const LIFT = () => `(Held by OPENRIG_HOST_HOLD_FILE at ${file}. Removing that file lifts it once the daemon sees it's gone; if it doesn't, remove the setting and restart the daemon.)`;

  it("holds only while the file exists, says where it comes from and how to lift it, and never when no file is named", async () => {
    expect(hostHoldFromEnv({}).current()).toBeNull();
    expect(await hostHoldFromEnv({ OPENRIG_HOST_HOLD_FILE: "  " }).refresh()).toBeNull();
    const hold = new HostHoldFile(file, () => 0, 0);
    expect(await hold.refresh()).toBeNull();
    fs.writeFileSync(file, JSON.stringify({ reason: "disk", message: "The disk is nearly full." }));
    await hold.refresh();
    expect(hold.current()).toMatchObject({ reason: "disk", message: `The disk is nearly full. ${LIFT()}` });
    expect(hold.current()?.since).toMatch(/^\d{4}-/);
    fs.rmSync(file);
    expect(await hold.refresh()).toBeNull();
  });

  it("an empty, partial, large or non-regular file still holds, with the default words, never reading more than a small file", async () => {
    fs.writeFileSync(file, "{\"reas");
    const partial = await new HostHoldFile(file).refresh();
    expect(partial).toMatchObject({ reason: "host" });
    expect(partial?.message).toMatch(/new agents and new work wait/);
    expect(partial?.message).toContain(LIFT());
    fs.writeFileSync(file, JSON.stringify({ reason: "disk", message: "x".repeat(MAX_CONTENT_BYTES) }));
    expect(await new HostHoldFile(file).refresh()).toMatchObject({ reason: "host" });
    fs.rmSync(file);
    fs.mkdirSync(file);
    expect(await new HostHoldFile(file).refresh()).toMatchObject({ reason: "host" });
  });

  it("when it can't tell whether the file exists, it holds and says so, with how to lift it", async () => {
    const blocker = path.join(dir, "not-a-folder");
    fs.writeFileSync(blocker, "");
    const inner = path.join(blocker, "hold.json");
    const hold = await new HostHoldFile(inner).refresh();
    expect(hold).toMatchObject({ reason: "unknown" });
    expect(hold?.message).toContain(`can't tell whether the machine's hold is set (OPENRIG_HOST_HOLD_FILE at ${inner}: ENOTDIR)`);
    expect(hold?.message).toMatch(/remove the setting and restart the daemon, to lift it/);
  });

  it("answers from its last read without waiting, and reads again once its interval has passed", async () => {
    let now = 0;
    const hold = new HostHoldFile(file, () => now, 10_000);
    await hold.refresh();
    fs.writeFileSync(file, "");
    now = 9_999;
    expect(hold.current()).toBeNull();
    now = 10_000;
    expect(hold.current()).toBeNull();   // the due read starts here, off the loop
    await hold.refresh();
    expect(hold.current()).not.toBeNull();
  });

  it("once started, reads in the background every interval, so its answer is never more than one interval old", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const hold = new HostHoldFile(file, () => Date.now(), 10_000);
      await hold.refresh();
      hold.start();
      fs.writeFileSync(file, "");
      vi.advanceTimersByTime(10_000);
      await vi.waitFor(() => expect(hold.current()).not.toBeNull());
      hold.stop();
    } finally { vi.useRealTimers(); }
  });

  it("a read that never answers is 'can't tell (timeout)' within its bound, and its late answer is dropped", async () => {
    let settle: (hold: HostHold | null) => void = () => {};
    const hold = new HostHoldFile(file, () => Date.now(), 60_000, 20, () => new Promise<HostHold | null>((resolve) => { settle = resolve; }));
    const first = await hold.refresh();   // as daemon start awaits it: answered within the bound
    expect(first).toMatchObject({ reason: "unknown" });
    expect(first?.message).toContain(`(OPENRIG_HOST_HOLD_FILE at ${file}: timeout)`);
    settle(null);   // the stalled call answers late: 'clear', but the daemon's answer is the newer one
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(hold.current()).toMatchObject({ reason: "unknown" });
  });

  it("the daemon's own reads never settle, then the file is removed; a child process sees it, with no restart and no second call in the daemon", async () => {
    fs.writeFileSync(file, JSON.stringify({ reason: "disk", message: "Full." }));
    let inDaemon = 0;
    const hung = () => { inDaemon++; return new Promise<HostHold | null>(() => {}); };
    const hold = new HostHoldFile(file, () => Date.now(), 60_000, 1_500, hung);   // the real child probe
    expect(await hold.refresh()).toMatchObject({ reason: "unknown" });
    expect(await hold.refresh()).toMatchObject({ reason: "disk", message: `Full. (Held by OPENRIG_HOST_HOLD_FILE at ${file}. Removing that file lifts it once the daemon sees it's gone; if it doesn't, remove the setting and restart the daemon.)` });
    fs.rmSync(file);
    expect(await hold.refresh()).toBeNull();
    expect(await hold.refresh()).toBeNull();
    expect(inDaemon).toBe(1);
  });

  it("probes that keep timing out are spaced out, doubling to a ceiling; a probe that answers resets the spacing; a settled call brings reads back into the daemon", async () => {
    let now = 0, probes = 0, probeTimesOut = true;
    let settle: () => void = () => {};
    const inDaemon = () => new Promise<HostHold | null>((resolve) => { settle = () => resolve(null); });
    const probe = async () => { probes++; return probeTimesOut ? { hold: null, timedOut: true } : { hold: null, timedOut: false }; };
    const hold = new HostHoldFile(file, () => now, 10_000, 5, inDaemon, probe);
    await hold.refresh();
    await hold.refresh(); expect(probes).toBe(1);
    now = 19_999; await hold.refresh(); expect(probes).toBe(1);
    now = 20_000; await hold.refresh(); expect(probes).toBe(2);
    now = 59_999; await hold.refresh(); expect(probes).toBe(2);
    now = 60_000; await hold.refresh(); expect(probes).toBe(3);
    for (let i = 0; i < 20; i++) { now += MAX_PROBE_DELAY_MS; await hold.refresh(); }
    const at = probes; now += MAX_PROBE_DELAY_MS - 1; await hold.refresh(); expect(probes).toBe(at);
    probeTimesOut = false; now += 1; await hold.refresh(); expect(probes).toBe(at + 1);
    await hold.refresh(); expect(probes).toBe(at + 2);
    settle(); await new Promise((r) => setTimeout(r, 0));
    await hold.refresh(); expect(probes).toBe(at + 2);
  });

  it("the child probe reads what the daemon would, and is killed at its bound", async () => {
    fs.writeFileSync(file, JSON.stringify({ reason: "disk", message: "Full." }));
    expect(await childProbe(file, 5_000)).toMatchObject({ timedOut: false, hold: { reason: "disk" } });
    fs.writeFileSync(file, "x".repeat(MAX_CONTENT_BYTES + 1));
    expect(await childProbe(file, 5_000)).toMatchObject({ timedOut: false, hold: { reason: "host" } });
    fs.rmSync(file);
    expect(await childProbe(file, 5_000)).toEqual({ hold: null, timedOut: false });
    const started = Date.now();
    const stuck = await childProbe(file, 200, "timer", [process.execPath, "-e", "setTimeout(() => {}, 60000)"]);
    expect(stuck.timedOut).toBe(true);
    expect(stuck.hold?.message).toContain(": timeout)");
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("a killed probe child is counted until it exits, so no more than the cap are alive; once they exit, probes start again", async () => {
    fs.writeFileSync(file, "");
    const linger = [process.execPath, "-e", "setTimeout(() => {}, 1500)"];   // killed with a signal that doesn't end it: as a child held in the kernel
    expect(await childProbe(file, 100, "timer", linger, "SIGCONT")).toMatchObject({ timedOut: true });
    expect(await childProbe(file, 100, "timer", linger, "SIGCONT")).toMatchObject({ timedOut: true });
    expect(liveProbeCount()).toBe(MAX_LIVE_PROBES);
    const started = Date.now();
    expect(await childProbe(file, 5_000)).toMatchObject({ timedOut: true, hold: { reason: "unknown" } });   // refused at once, nothing spawned
    expect(Date.now() - started).toBeLessThan(500);
    expect(liveProbeCount()).toBe(MAX_LIVE_PROBES);
    await vi.waitFor(() => expect(liveProbeCount()).toBe(0), { timeout: 5_000 });
    expect(await childProbe(file, 5_000)).toMatchObject({ timedOut: false, hold: { reason: "host" } });
    expect(liveProbeCount()).toBe(0);
  });

  it("control: the daemon's read and two timed children never end, then the file is removed; its reported change brings a fresh look, within the bound, with no restart", async () => {
    fs.writeFileSync(file, JSON.stringify({ reason: "disk", message: "Full." }));
    let inDaemon = 0, maxTimer = 0, maxChange = 0;
    const hung = () => { inDaemon++; return new Promise<HostHold | null>(() => {}); };
    const retained = [process.execPath, "-e", "setTimeout(() => {}, 12000)"];   // as children held in the kernel: their exits don't arrive here
    const probe = async (p: string, t: number, slot?: ProbeSlot) => {
      const r = slot && slot !== "timer" ? await childProbe(p, t, slot) : await childProbe(p, t, "timer", retained, "SIGCONT");
      maxTimer = Math.max(maxTimer, liveProbeCount("timer")); maxChange = Math.max(maxChange, liveProbeCount("change"));
      return r;
    };
    const hold = new HostHoldFile(file, () => Date.now(), 40, 1_500, hung, probe);   // the real watcher child
    expect(await hold.refresh()).toMatchObject({ reason: "unknown" });
    hold.start();
    try {
      // The timed children fill their slots and stay.
      await vi.waitFor(async () => { await hold.refresh(); expect(liveProbeCount("timer")).toBe(MAX_LIVE_PROBES); }, { timeout: 10_000, interval: 50 });
      expect(await hold.refresh()).toMatchObject({ reason: "unknown" });   // nothing changed, so no fresh look: still can't tell, and it holds
      fs.rmSync(file);
      await vi.waitFor(async () => expect(await hold.refresh()).toBeNull(), { timeout: 10_000, interval: 50 });
      expect(hold.current()).toBeNull();   // nothing held: delivery and launches go ahead
      expect(liveProbeCount("timer")).toBe(MAX_LIVE_PROBES);   // the stuck ones never ended
      expect(maxTimer).toBeLessThanOrEqual(MAX_LIVE_PROBES);
      expect(maxChange).toBeLessThanOrEqual(1);
      expect(inDaemon).toBe(1);
    } finally { hold.stop(); }
    await vi.waitFor(() => expect(liveProbeCount()).toBe(0), { timeout: 15_000 });
  }, 40_000);

  it("a change look counts against its own change until it exits: the same change waits for it, a later change doesn't; a backstop across changes", async () => {
    await vi.waitFor(() => expect(liveProbeCount()).toBe(0), { timeout: 15_000 });
    fs.writeFileSync(file, "");
    const linger = [process.execPath, "-e", "setTimeout(() => {}, 2500)"];
    expect(await childProbe(file, 100, "change:1", linger, "SIGCONT")).toMatchObject({ timedOut: true });
    expect(liveProbeCount("change")).toBe(1);
    expect(await childProbe(file, 5_000, "change:1")).toMatchObject({ refused: true, timedOut: true });   // the same change: waits
    expect(await childProbe(file, 5_000, "change:2")).toMatchObject({ timedOut: false, hold: { reason: "host" } });   // a later one: looked at
    for (let g = 3; liveProbeCount("change") < MAX_CHANGE_LOOKS; g++) await childProbe(file, 100, `change:${g}`, linger, "SIGCONT");
    expect(await childProbe(file, 5_000, "change:99")).toMatchObject({ refused: true });   // the backstop
    expect(liveProbeCount("change")).toBe(MAX_CHANGE_LOOKS);
    await vi.waitFor(() => expect(liveProbeCount()).toBe(0), { timeout: 10_000 });
  }, 30_000);

  // A fake watcher and fake looks, so the passes are exact: the daemon's call never settles.
  const fakes = (opts: { timer?: "refused" | "answer" } = {}) => {
    const state = { now: 0, file: true as boolean, spawned: 0, watchers: [] as { alive: boolean; watching: boolean; change: () => void }[], looks: [] as string[] };
    const hung = () => new Promise<HostHold | null>(() => {});
    const probe: HoldProbe = async (p, _t, slot = "timer") => {
      state.looks.push(slot);
      if (slot === "timer" && opts.timer !== "answer") return { hold: cannotTellFor(p), timedOut: true, refused: true };
      return { hold: state.file ? { reason: "disk", message: "Full.", since: null } : null, timedOut: false };
    };
    const watch: HoldWatch = (_p, onChange) => {
      state.spawned++;
      const w = { alive: true, watching: false, change: () => onChange() };
      state.watchers.push(w);
      return { alive: () => w.alive, watching: () => w.alive && w.watching, stop: () => { w.alive = false; } };
    };
    const ready = (w: { watching: boolean; change: () => void }) => { w.watching = true; w.change(); };
    return { state, hung, probe, watch, ready };
  };
  const cannotTellFor = (p: string): HostHold => ({ reason: "unknown", message: `${p}: timeout`, since: null });

  it("a watcher stopped when the daemon's call settles still counts until it exits: the next stall starts no second one", async () => {
    let now = 0, release = () => {};
    const watchers: { alive: boolean }[] = [];
    const watch: HoldWatch = () => {
      const w = { alive: true };
      watchers.push(w);
      return { alive: () => w.alive, watching: () => false, stop: () => { /* the kill is asked for; the kernel holds it, so no exit yet */ } };
    };
    const readFile = () => new Promise<HostHold | null>((resolve) => { release = () => resolve(null); });
    const probe: HoldProbe = async (p) => ({ hold: cannotTellFor(p), timedOut: true, refused: true });
    const hold = new HostHoldFile(file, () => now, 40, 20, readFile, probe, watch);
    hold.start();
    try {
      expect(await hold.refresh()).toMatchObject({ reason: "unknown" });   // the daemon's call stalls: watcher A
      expect(watchers).toHaveLength(1);
      release(); await new Promise((r) => setTimeout(r, 10));               // it settles: A is stopped, and hasn't exited
      now += 10 * MAX_PROBE_DELAY_MS;
      expect(await hold.refresh()).toMatchObject({ reason: "unknown" });   // a new stall
      now += 10 * MAX_PROBE_DELAY_MS; await hold.refresh();
      expect(watchers).toHaveLength(1);                                     // A still counts: no second watcher
      watchers[0]!.alive = false;                                           // A exits at last
      now += 10 * MAX_PROBE_DELAY_MS; await hold.refresh();
      expect(watchers).toHaveLength(2);
    } finally { hold.stop(); }
  });

  it("a change reported after the last answer, with no look for it, never gets that answer back: can't tell until it's looked at", async () => {
    const f = fakes();
    let lookFor2 = false;
    const probe: HoldProbe = async (p, t, slot = "timer") =>
      slot === "change:2" && !lookFor2 ? { hold: cannotTellFor(p), timedOut: true, refused: true } : f.probe(p, t, slot);
    const hold = new HostHoldFile(file, () => f.state.now, 40, 20, f.hung, probe, f.watch);
    hold.start();
    try {
      await hold.refresh();
      f.state.file = false; f.ready(f.state.watchers[0]!);   // change 1 (the watch set): looked at, and clear
      expect(await hold.refresh()).toBeNull();
      f.state.file = true; f.state.watchers[0]!.change();     // change 2: a hold file appears; its look can't be made yet
      expect(await hold.refresh()).toMatchObject({ reason: "unknown" });
      lookFor2 = true;
      expect(await hold.refresh()).toMatchObject({ reason: "disk" });
    } finally { hold.stop(); }
  });

  it("a look's answer that arrives after a newer change was reported isn't published as clear: the newer change gets its own look", async () => {
    const f = fakes();
    let answerLook1: (r: { hold: HostHold | null; timedOut: boolean }) => void = () => {};
    const probe: HoldProbe = (p, t, slot = "timer") =>
      slot === "change:1" ? new Promise((resolve) => { answerLook1 = resolve; }) : f.probe(p, t, slot);
    const hold = new HostHoldFile(file, () => f.state.now, 40, 20, f.hung, probe, f.watch);
    hold.start();
    try {
      await hold.refresh();
      f.state.file = false; f.ready(f.state.watchers[0]!);      // change 1: its look is out, and sees no file
      const pass = hold.refresh();
      await new Promise((r) => setTimeout(r, 5));
      f.state.file = true; f.state.watchers[0]!.change();        // the file appears and change 2 is reported, before that answer lands
      answerLook1({ hold: null, timedOut: false });
      expect(await pass).toMatchObject({ reason: "disk" });       // not the stale clear: change 2 was looked at too
      expect(hold.current()).toMatchObject({ reason: "disk" });
      expect(f.state.looks).toContain("change:2");
    } finally { hold.stop(); }
  });

  it("a timed look's answer that arrives after a newer change was reported isn't published as clear either", async () => {
    const f = fakes({ timer: "answer" });
    let answerTimer: ((r: { hold: HostHold | null; timedOut: boolean }) => void) | null = null;
    let deferTimer = false;
    const probe: HoldProbe = (p, t, slot = "timer") =>
      slot === "timer" && deferTimer ? new Promise((resolve) => { answerTimer = resolve; }) : f.probe(p, t, slot);
    const hold = new HostHoldFile(file, () => f.state.now, 40, 20, f.hung, probe, f.watch);
    hold.start();
    try {
      await hold.refresh();
      f.state.file = false; f.ready(f.state.watchers[0]!);
      expect(await hold.refresh()).toBeNull();                    // change 1 looked at: clear, and nothing owed
      deferTimer = true;
      const pass = hold.refresh();                                // a timed look, out, seeing no file
      await vi.waitFor(() => expect(answerTimer).not.toBeNull());
      f.state.file = true; f.state.watchers[0]!.change();         // the file appears and change 2 is reported
      answerTimer!({ hold: null, timedOut: false });
      expect(await pass).not.toBeNull();                          // can't tell (or held), never the stale clear
      deferTimer = false;
      expect(await hold.refresh()).toMatchObject({ reason: "disk" });   // change 2's own look
    } finally { hold.stop(); }
  });

  it("the first change look is held in the kernel too; a later real removal still gets its own look, and clears, with no restart", async () => {
    fs.writeFileSync(file, JSON.stringify({ reason: "disk", message: "Full." }));
    let inDaemon = 0;
    const hung = () => { inDaemon++; return new Promise<HostHold | null>(() => {}); };
    const retained = [process.execPath, "-e", "setTimeout(() => {}, 12000)"];
    const probe = async (p: string, t: number, slot?: ProbeSlot) =>
      slot === "change:1" || !slot || slot === "timer" ? childProbe(p, t, slot ?? "timer", retained, "SIGCONT") : childProbe(p, t, slot);
    const hold = new HostHoldFile(file, () => Date.now(), 40, 1_500, hung, probe);   // the real watcher child
    expect(await hold.refresh()).toMatchObject({ reason: "unknown" });
    hold.start();
    try {
      // The watch's start (change 1) gets a look that never ends; the timed children fill their slots and stay.
      await vi.waitFor(async () => { await hold.refresh(); expect(liveProbeCount("timer")).toBe(MAX_LIVE_PROBES); expect(liveProbeCount("change:1")).toBe(1); },
        { timeout: 15_000, interval: 50 });
      fs.rmSync(file);   // a real removal, reported: a fresh look of this path would answer
      await vi.waitFor(async () => expect(await hold.refresh()).toBeNull(), { timeout: 10_000, interval: 50 });
      expect(hold.current()).toBeNull();
      expect(liveProbeCount("timer")).toBe(MAX_LIVE_PROBES);
      expect(liveProbeCount("change:1")).toBe(1);   // the stuck first look never ended
      expect(inDaemon).toBe(1);
    } finally { hold.stop(); }
    await vi.waitFor(() => expect(liveProbeCount()).toBe(0), { timeout: 20_000 });
  }, 60_000);

  it("the watch dies, the file appears meanwhile, and its replacement never sets its watch: the old clear answer isn't revived", async () => {
    const f = fakes();
    const hold = new HostHoldFile(file, () => f.state.now, 10_000, 5, f.hung, f.probe, f.watch);
    await hold.refresh();   // the daemon's call is stuck from here
    hold.start();
    f.state.file = false;
    f.ready(f.state.watchers[0]!);
    expect(await hold.refresh()).toBeNull();   // a change look: clear
    expect(await hold.refresh()).toBeNull();   // a pass with no look: the clear answer stands while the watch is set
    f.state.watchers[0]!.alive = false;   // the watch dies...
    f.state.file = true;                  // ...and the file appears while nothing watches
    f.state.now += 10_000;
    expect(await hold.refresh()).toMatchObject({ reason: "unknown" });   // its replacement is alive but has no watch yet: can't tell
    expect(f.state.spawned).toBe(2);
    f.state.now += 60_000;
    expect(await hold.refresh()).toMatchObject({ reason: "unknown" });   // still never ready: still can't tell
    f.ready(f.state.watchers[1]!);   // it sets its watch at last: that's a change, so a fresh look
    expect(await hold.refresh()).toMatchObject({ reason: "disk" });
  });

  it("the watcher runs only while the daemon's call is stuck; a watcher that keeps failing is restarted on a doubling spacing, not every pass", async () => {
    const f = fakes();
    let healthy = true;
    const inDaemon = () => (healthy ? Promise.resolve(null) : new Promise<HostHold | null>(() => {}));
    const hold = new HostHoldFile(file, () => f.state.now, 10_000, 5, inDaemon, f.probe, f.watch);
    hold.start();
    for (let i = 0; i < 5; i++) { f.state.now += 10_000; await hold.refresh(); }
    expect(f.state.spawned).toBe(0);   // a healthy machine: no watcher
    healthy = false;
    await hold.refresh();   // stuck now: the watcher starts
    expect(f.state.spawned).toBe(1);
    const starts: number[] = [];
    for (let t = 0; t < 30 * 60_000; t += 1_000) {
      f.state.now += 1_000;
      for (const w of f.state.watchers) w.alive = false;   // each one fails at once (a missing folder, say)
      const before = f.state.spawned; await hold.refresh(); if (f.state.spawned > before) starts.push(f.state.now);
    }
    const gaps = starts.slice(1).map((t, i) => t - starts[i]!);
    expect(gaps.slice(0, 3)).toEqual([20_000, 40_000, 80_000]);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(MAX_PROBE_DELAY_MS + 1_000);
    expect(starts.length).toBeLessThan(15);   // not one every read interval (that would be 180)
    hold.stop();
  });

  it("a standing answer lasts at most MAX_PROBE_DELAY_MS: then it's can't tell, and a fresh look is tried for it", async () => {
    const f = fakes();
    const hold = new HostHoldFile(file, () => f.state.now, 10_000, 5, f.hung, f.probe, f.watch);
    await hold.refresh(); hold.start();
    f.state.file = false; f.ready(f.state.watchers[0]!);
    expect(await hold.refresh()).toBeNull();
    f.state.now += MAX_PROBE_DELAY_MS - 1;
    expect(await hold.refresh()).toBeNull();
    const looks = f.state.looks.filter((l) => l !== "timer").length;
    f.state.now += 1;
    expect(await hold.refresh()).toBeNull();   // aged out, and looked at afresh in the same pass: still clear
    expect(f.state.looks.filter((l) => l !== "timer").length).toBe(looks + 1);
  });

  it("the watcher child says when its watch is set and when the file changes, and ends when stopped", async () => {
    fs.writeFileSync(file, "");
    let changes = 0;
    const w = childWatch(file, () => { changes++; }, 5_000);
    try {
      await vi.waitFor(() => expect(changes).toBeGreaterThanOrEqual(1), { timeout: 5_000 });   // ready
      const seen = changes;
      fs.rmSync(file);
      await vi.waitFor(() => expect(changes).toBeGreaterThan(seen), { timeout: 5_000 });
      expect(w.alive()).toBe(true);
    } finally { w.stop(); }
    expect(w.watching()).toBe(false);
    await vi.waitFor(() => expect(w.alive()).toBe(false), { timeout: 5_000 });   // alive until its exit arrives
  });

  it("in the background, a read that starts hanging replaces a clear answer with 'can't tell' instead of leaving it stale", async () => {
    let hang = false;
    const hold = new HostHoldFile(file, () => Date.now(), 15, 10, () => hang ? new Promise<HostHold | null>(() => {}) : Promise.resolve(null),
      async (p) => ({ hold: { reason: "unknown", message: `${p}: timeout`, since: null }, timedOut: true }));   // the file system stays stuck for the child too
    expect(await hold.refresh()).toBeNull();
    hang = true;
    hold.start();
    try {
      await vi.waitFor(() => expect(hold.current()).toMatchObject({ reason: "unknown" }), { timeout: 2_000 });
    } finally { hold.stop(); }
  });

  it("reads at most its limit from the open file, so a file that grew after its stat keeps the default words", async () => {
    fs.writeFileSync(file, JSON.stringify({ reason: "disk", message: "x".repeat(MAX_CONTENT_BYTES * 2) }));
    const small = { ...fs.statSync(file), size: 10, isFile: () => true, mtime: new Date() } as unknown as fs.Stats;
    const spy = vi.spyOn(fs.promises, "stat").mockResolvedValueOnce(small);
    try {
      const hold = await new HostHoldFile(file).refresh();
      expect(hold).toMatchObject({ reason: "host" });
      expect(hold?.message).toMatch(/new agents and new work wait/);
    } finally { spy.mockRestore(); }
  });

  it("never holds the kernel's seats or a person's address", async () => {
    fs.writeFileSync(file, "");
    const hold = new HostHoldFile(file, () => 0, 60_000);
    await hold.refresh();
    expect(hold.holdsSession("dev1-impl@r01")).toBe(true);
    expect(hold.holdsSession("advisor-lead@kernel")).toBe(false);
    expect(hold.holdsSession("operator-agent@kernel")).toBe(false);
    expect(hold.holdsSession("alex")).toBe(false);
  });
});

describe("delivery while the machine holds", () => {
  let db: Database.Database;
  beforeEach(() => { db = createFullTestDb(); });
  afterEach(() => { db.close(); });

  it("holds automatic delivery, the hook bridge's too, and counts as a hold in force", async () => {
    const drains = new RigDeliveryDrainStore(db);
    expect(drains.anyHeld()).toBe(false);
    const hold = new HostHoldFile(file, () => 0, 60_000);
    await hold.refresh();
    drains.attachHostHold(session => hold.holdsSession(session), () => hold.current() !== null);
    expect(drains.anyHeld()).toBe(false);
    expect(drains.holds("dev1-impl@r01")).toBe(false);
    fs.writeFileSync(file, "");
    await hold.refresh();
    expect(drains.anyHeld()).toBe(true);
    expect(drains.holds("dev1-impl@r01")).toBe(true);
    expect(drains.drainHolds("dev1-impl@r01")).toBe(true);
    expect(drains.holds("advisor-lead@kernel")).toBe(false);
    expect(drains.heldByTerminalServer("dev1-impl@r01")).toBe(false);
    fs.rmSync(file);
    await hold.refresh();
    expect(drains.holds("dev1-impl@r01")).toBe(false);
  });

  it("holds a current local seat under a legacy or adopted name too, as the daemon wires it; people and the kernel never", async () => {
    const rigs = new RigRepository(db), sessions = new SessionRegistry(db);
    const rig = rigs.createRig("r01");
    const node = rigs.addNode(rig.id, "captain", { role: "worker", runtime: "claude-code" });
    sessions.registerSession(node.id, "r07-captain");   // a legacy name, not member@rig
    const kernel = rigs.createRig("kernel");
    const advisor = rigs.addNode(kernel.id, "advisor-lead", { role: "worker", runtime: "claude-code" });
    sessions.registerSession(advisor.id, "r09-advisor");
    fs.writeFileSync(file, "");
    const hold = new HostHoldFile(file, () => 0, 60_000);
    await hold.refresh();
    const drains = new RigDeliveryDrainStore(db);
    drains.attachHostHold(session => hold.holdsSession(session, s => drains.rigNameForSession(s)), () => hold.current() !== null);
    expect(drains.holds("r07-captain")).toBe(true);
    expect(drains.holds("dev1-impl@r01")).toBe(true);
    expect(drains.holds("r09-advisor")).toBe(false);
    expect(drains.holds("advisor-lead@kernel")).toBe(false);
    expect(drains.holds("human@host")).toBe(false);
  });

  it("says when it lifts, once per lift, so waiting work is offered again then", async () => {
    const hold = new HostHoldFile(file, () => 0, 60_000);
    const lifted = vi.fn();
    hold.onClear(lifted);
    await hold.refresh();                      // none to begin with: nothing lifted
    fs.writeFileSync(file, ""); await hold.refresh();
    expect(lifted).not.toHaveBeenCalled();
    fs.rmSync(file); await hold.refresh();
    expect(lifted).toHaveBeenCalledTimes(1);
    await hold.refresh();
    expect(lifted).toHaveBeenCalledTimes(1);   // none again isn't another lift
  });

  it("fails open when the hold can't be read", () => {
    const drains = new RigDeliveryDrainStore(db);
    vi.spyOn(console, "error").mockImplementation(() => {});
    drains.attachHostHold(() => { throw new Error("boom"); }, () => { throw new Error("boom"); });
    expect(drains.anyHeld()).toBe(false);
    expect(drains.holds("dev1-impl@r01")).toBe(false);
  });
});

describe("launching while the machine holds", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  beforeEach(() => { db = createFullTestDb(); rigRepo = new RigRepository(db); });
  afterEach(() => { db.close(); });

  async function launcher(createSession: () => Promise<TmuxResult>) {
    fs.writeFileSync(file, JSON.stringify({ reason: "disk", message: "The disk is nearly full." }));
    const hold = new HostHoldFile(file, () => 0, 60_000);
    await hold.refresh();
    return new NodeLauncher({
      db, rigRepo, sessionRegistry: new SessionRegistry(db), eventBus: new EventBus(db),
      tmuxAdapter: {
        createSession, killSession: async () => ({ ok: true as const }), listSessions: async () => [],
        listWindows: async () => [], listPanes: async () => [], hasSession: async () => false,
        sendText: async () => ({ ok: true as const }), sendKeys: async () => ({ ok: true as const }),
      } as unknown as TmuxAdapter,
      hostHold: () => hold.current(),
    });
  }

  it("refuses a new agent before touching anything, with the file's words", async () => {
    const rig = rigRepo.createRig("r01");
    rigRepo.addNode(rig.id, "dev1-impl", { role: "worker", runtime: "claude-code" });
    const createSession = vi.fn(async () => ({ ok: true as const }));
    const result = await (await launcher(createSession)).launchNode(rig.id, "dev1-impl");
    expect(result).toEqual({ ok: false, code: "host_hold", retryable: true,
      message: `The disk is nearly full. (Held by OPENRIG_HOST_HOLD_FILE at ${file}. Removing that file lifts it once the daemon sees it's gone; if it doesn't, remove the setting and restart the daemon.)` });
    expect(createSession).not.toHaveBeenCalled();
  });

  it("still starts the kernel, and still brings back an agent on restore", async () => {
    const kernel = rigRepo.createRig("kernel");
    rigRepo.addNode(kernel.id, "advisor-lead", { role: "worker", runtime: "claude-code" });
    const rig = rigRepo.createRig("r01");
    rigRepo.addNode(rig.id, "dev1-impl", { role: "worker", runtime: "claude-code" });
    const createSession = vi.fn(async () => ({ ok: true as const }));
    const l = await launcher(createSession);
    const k = await l.launchNode(kernel.id, "advisor-lead");
    expect(k.ok ? "ok" : k.code).not.toBe("host_hold");
    const restored = await l.launchNode(rig.id, "dev1-impl", { processLimitsMode: "recovery" });
    expect(restored.ok ? "ok" : restored.code).not.toBe("host_hold");
    expect(createSession).toHaveBeenCalledTimes(2);
  });
});

describe("the host hold on /healthz", () => {
  it.each([false, true])("says held or clear where it's configured, and nothing where it isn't (monitor: %s)", async (monitored) => {
    const db = createFullTestDb();
    const monitor = monitored ? new EventLoopMonitor() : undefined;
    const hold = new HostHoldFile(file, () => 0, 60_000);
    await hold.refresh();
    const held = createTestApp(db, { eventLoopMonitor: monitor, appDeps: { hostHoldState: () => (hold.current() ? "held" : "clear") } }).app;
    const plain = createTestApp(db, { eventLoopMonitor: monitor }).app;
    try {
      expect(await (await held.request("/healthz")).json()).toMatchObject({ status: "ok", hostHold: "clear" });
      fs.writeFileSync(file, JSON.stringify({ reason: "disk" }));
      await hold.refresh();
      expect(await (await held.request("/healthz")).json()).toMatchObject({ status: "ok", hostHold: "held" });
      expect(await (await plain.request("/healthz")).json()).not.toHaveProperty("hostHold");
    } finally {
      monitor?.stop();
      db.close();
    }
  });
});
