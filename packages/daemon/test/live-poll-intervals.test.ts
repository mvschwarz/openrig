// The two poll settings, daemon.seat_poll_interval_ms and daemon.identity_poll_interval_ms, applied to a running daemon:
// a saved change (set or reset) moves the pollers within about a second, an environment override keeps them where they
// are, and a change never leaves two timers running or two sweeps overlapping.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdtempSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { followPollIntervals, POLL_SETTINGS_CHECK_MS } from "../src/domain/live-poll-intervals.js";
import { SAMPLING_AUTHORITY_WINDOW_MS, SeatActivityService } from "../src/domain/seat-activity-service.js";
import { SeatStructuralActivityService } from "../src/domain/seat-structural-activity-service.js";
import { SeatIdentityReconciler } from "../src/domain/seat-identity-reconciler.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { psRoutes } from "../src/routes/ps.js";
import { PsProjectionService } from "../src/domain/ps-projection.js";
import { createFullTestDb } from "./helpers/test-app.js";

const SEAT = "daemon.seat_poll_interval_ms";
const IDENTITY = "daemon.identity_poll_interval_ms";

function fakePoller(running: number | null) {
  let ms = running;
  return {
    runningIntervalMs: () => ms,
    setPollIntervalMs: vi.fn((next: number) => { if (ms !== null) ms = next; }),
  };
}

function fakeStore(values: Record<string, { value: unknown; source: string }>) {
  return { configPath: "/unused", resolveOne: vi.fn((key: string) => values[key]!) };
}

describe("followPollIntervals", () => {
  let stamp: string | null;
  const log = vi.fn();
  const warn = vi.fn();
  let follower: { check(): void; stop(): void } | undefined;
  beforeEach(() => { stamp = "1:1"; log.mockClear(); warn.mockClear(); });
  afterEach(() => follower?.stop());

  const follow = (store: ReturnType<typeof fakeStore>, seat: ReturnType<typeof fakePoller>[], identity: ReturnType<typeof fakePoller>[]) =>
    (follower = followPollIntervals({ seat, identity, store: store as never, fileStamp: () => stamp, log, warn }));

  it("moves every running poller to a saved change, once, and says so", () => {
    const values = { [SEAT]: { value: 1000, source: "default" }, [IDENTITY]: { value: 5000, source: "default" } };
    const activity = fakePoller(1000); const structural = fakePoller(1000); const identity = fakePoller(5000);
    const f = follow(fakeStore(values), [activity, structural], [identity]);
    f.check();
    expect(activity.setPollIntervalMs).not.toHaveBeenCalled();
    expect(identity.setPollIntervalMs).not.toHaveBeenCalled();

    values[SEAT] = { value: 2000, source: "file" };
    values[IDENTITY] = { value: 15000, source: "file" };
    stamp = "2:2";
    f.check();
    expect(activity.setPollIntervalMs).toHaveBeenCalledWith(2000);
    expect(structural.setPollIntervalMs).toHaveBeenCalledWith(2000);
    expect(identity.setPollIntervalMs).toHaveBeenCalledWith(15000);
    expect(log.mock.calls.map((c) => String(c[0]))).toEqual([
      "[seat-activity] daemon.seat_poll_interval_ms is now 2000 ms (was 1000 ms); applied from the next poll",
      "[seat-activity] daemon.seat_poll_interval_ms is now 2000 ms (was 1000 ms); applied from the next poll",
      "[seat-identity] daemon.identity_poll_interval_ms is now 15000 ms (was 5000 ms); applied from the next poll",
    ]);
  });

  it("reads the settings only when config.json changed", () => {
    const store = fakeStore({ [SEAT]: { value: 1000, source: "default" }, [IDENTITY]: { value: 5000, source: "default" } });
    const f = follow(store, [fakePoller(1000)], [fakePoller(5000)]);
    f.check(); f.check(); f.check();
    expect(store.resolveOne).toHaveBeenCalledTimes(2);
    stamp = "missing";
    f.check(); f.check();
    expect(store.resolveOne).toHaveBeenCalledTimes(4);
  });

  it("a reset back to the default moves the pollers back", () => {
    const values = { [SEAT]: { value: 1500, source: "file" }, [IDENTITY]: { value: 30000, source: "file" } };
    const activity = fakePoller(1500); const identity = fakePoller(30000);
    const f = follow(fakeStore(values), [activity], [identity]);
    f.check();
    values[SEAT] = { value: 1000, source: "default" };
    values[IDENTITY] = { value: 5000, source: "default" };
    stamp = "missing";
    f.check();
    expect(activity.runningIntervalMs()).toBe(1000);
    expect(identity.runningIntervalMs()).toBe(5000);
  });

  it("an environment value keeps the pollers where they are when the saved value changes under it", () => {
    const values = { [SEAT]: { value: 1500, source: "env" }, [IDENTITY]: { value: 10000, source: "env" } };
    const activity = fakePoller(1500); const identity = fakePoller(10000);
    const f = follow(fakeStore(values), [activity], [identity]);
    stamp = "3:3";
    f.check();
    expect(activity.setPollIntervalMs).not.toHaveBeenCalled();
    expect(identity.setPollIntervalMs).not.toHaveBeenCalled();
  });

  it("a read that fails keeps the running cadence and is tried again at the next check", () => {
    const store = fakeStore({ [SEAT]: { value: 2000, source: "file" }, [IDENTITY]: { value: 5000, source: "default" } });
    store.resolveOne.mockImplementationOnce(() => { throw new Error("Unexpected end of JSON input"); });
    const activity = fakePoller(1000);
    const f = follow(store, [activity], [fakePoller(5000)]);
    f.check();
    expect(activity.runningIntervalMs()).toBe(1000);
    f.check();
    expect(activity.runningIntervalMs()).toBe(2000);
  });

  it("a stamp it can't read changes nothing until it can", () => {
    const store = fakeStore({ [SEAT]: { value: 2000, source: "file" }, [IDENTITY]: { value: 5000, source: "default" } });
    const activity = fakePoller(1000);
    const f = follow(store, [activity], [fakePoller(5000)]);
    stamp = null;
    f.check();
    expect(store.resolveOne).not.toHaveBeenCalled();
    stamp = "4:4";
    f.check();
    expect(activity.runningIntervalMs()).toBe(2000);
  });

  it("a file it can't check is reported once per failure, like a failed read, and says so when it can again", () => {
    const store = fakeStore({ [SEAT]: { value: 2000, source: "file" }, [IDENTITY]: { value: 5000, source: "default" } });
    const activity = fakePoller(1000);
    let fail: string | null = null;
    follower = followPollIntervals({ seat: [activity], identity: [fakePoller(5000)], store: store as never, log, warn,
      fileStamp: () => { if (fail) throw new Error(fail); return stamp; } });
    follower.check();
    expect(activity.runningIntervalMs()).toBe(2000);

    fail = "EACCES: permission denied, stat '/home/x/.openrig/config.json'";
    follower.check(); follower.check(); follower.check();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toBe("[poll settings] config.json could not be read (EACCES: permission denied, "
      + "stat '/home/x/.openrig/config.json'); seat polls stay at 2000 ms and identity polls at 5000 ms until it can");
    fail = "EIO: i/o error, stat '/home/x/.openrig/config.json'";
    follower.check();
    expect(warn).toHaveBeenCalledTimes(2);

    // Checkable again with the file unchanged: nothing to re-read, and it says the settings follow the file again.
    fail = null;
    follower.check();
    expect(log).toHaveBeenCalledWith("[poll settings] config.json can be read again; the poll settings follow it from now on");
    expect(store.resolveOne).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("an out-of-range value runs at the default, with one warning per change of the file, not one per check", () => {
    const store = fakeStore({ [SEAT]: { value: 9000, source: "file" }, [IDENTITY]: { value: 5000, source: "default" } });
    const activity = fakePoller(1500);
    const f = follow(store, [activity], [fakePoller(5000)]);
    f.check(); f.check(); f.check();
    expect(activity.runningIntervalMs()).toBe(1000);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain("daemon.seat_poll_interval_ms=9000");
  });

  it("leaves a poller that isn't running alone", () => {
    const store = fakeStore({ [SEAT]: { value: 2000, source: "file" }, [IDENTITY]: { value: 5000, source: "default" } });
    const stopped = fakePoller(null);
    follow(store, [stopped], []).check();
    expect(stopped.setPollIntervalMs).not.toHaveBeenCalled();
  });

  it("checks on its own timer, about once a second, until stopped", () => {
    vi.useFakeTimers();
    try {
      const store = fakeStore({ [SEAT]: { value: 2000, source: "file" }, [IDENTITY]: { value: 5000, source: "default" } });
      const activity = fakePoller(1000);
      const f = follow(store, [activity], []);
      expect(POLL_SETTINGS_CHECK_MS).toBe(1000);
      vi.advanceTimersByTime(1000);
      expect(activity.runningIntervalMs()).toBe(2000);
      f.stop();
      stamp = "5:5";
      store.resolveOne.mockClear();
      vi.advanceTimersByTime(5000);
      expect(store.resolveOne).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
});

describe("followPollIntervals with the real settings store and config.json", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "live-poll-"));
    vi.stubEnv("OPENRIG_SEAT_POLL_INTERVAL_MS", "");
    vi.stubEnv("OPENRIG_IDENTITY_POLL_INTERVAL_MS", "");
  });
  afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

  it("applies rig config set and reset as they are saved, and an environment override masks the saved value", () => {
    const store = new SettingsStore(join(dir, "config.json"));
    const activity = fakePoller(1000); const identity = fakePoller(5000);
    const f = followPollIntervals({ seat: [activity], identity: [identity], store, log: vi.fn(), warn: vi.fn() });
    try {
      f.check();
      store.set(SEAT as never, "2000");
      store.set(IDENTITY as never, "20000");
      f.check();
      expect(activity.runningIntervalMs()).toBe(2000);
      expect(identity.runningIntervalMs()).toBe(20000);

      store.reset(SEAT as never);
      f.check();
      expect(activity.runningIntervalMs()).toBe(1000);

      vi.stubEnv("OPENRIG_IDENTITY_POLL_INTERVAL_MS", "20000");
      store.set(IDENTITY as never, "7000");
      f.check();
      expect(identity.runningIntervalMs()).toBe(20000);
    } finally { f.stop(); }
  });

  it.each(["in-place", "replacement"] as const)("detects a same-size %s config edit within one mtime tick", (kind) => {
    const path = join(dir, "config.json");
    const savedAt = new Date("2026-01-01T00:00:00Z");
    const content = (ms: number) => JSON.stringify({ daemon: { seatPollIntervalMs: ms } });
    writeFileSync(path, content(2000));
    utimesSync(path, savedAt, savedAt);
    const before = statSync(path);
    const store = new SettingsStore(path);
    const resolve = vi.spyOn(store, "resolveOne");
    const activity = fakePoller(1000);
    const f = followPollIntervals({ seat: [activity], identity: [], store, log: vi.fn(), warn: vi.fn() });
    try {
      f.check();
      expect(activity.runningIntervalMs()).toBe(2000);
      const edited = kind === "replacement" ? join(dir, "replacement.json") : path;
      writeFileSync(edited, content(1500));
      utimesSync(edited, savedAt, savedAt);
      if (kind === "replacement") renameSync(edited, path);
      expect(statSync(path).size).toBe(before.size);
      expect(statSync(path).mtimeMs).toBe(before.mtimeMs);
      f.check();
      expect(activity.runningIntervalMs()).toBe(1500);
      const reads = resolve.mock.calls.length;
      f.check(); f.check();
      expect(resolve).toHaveBeenCalledTimes(reads);
    } finally { f.stop(); }
  });

  it("keeps stat-based detection above the content budget without rereading settings every tick", () => {
    const path = join(dir, "config.json");
    const savedAt = new Date("2026-01-01T00:00:00Z");
    const content = (ms: number) => JSON.stringify({ padding: "x".repeat(64 * 1024), daemon: { seatPollIntervalMs: ms } });
    writeFileSync(path, content(2000));
    utimesSync(path, savedAt, savedAt);
    const store = new SettingsStore(path);
    const resolve = vi.spyOn(store, "resolveOne");
    const activity = fakePoller(1000);
    const f = followPollIntervals({ seat: [activity], identity: [], store, log: vi.fn(), warn: vi.fn() });
    try {
      f.check();
      expect(activity.runningIntervalMs()).toBe(2000);
      const reads = resolve.mock.calls.length;
      writeFileSync(path, content(1500));
      utimesSync(path, savedAt, savedAt);
      f.check(); f.check();
      expect(activity.runningIntervalMs()).toBe(2000); // Large-file limit: unchanged stat is still unchanged.
      expect(resolve).toHaveBeenCalledTimes(reads);
      utimesSync(path, savedAt, new Date(savedAt.getTime() + 1000));
      f.check();
      expect(activity.runningIntervalMs()).toBe(1500);
    } finally { f.stop(); }
  });

  it("a malformed config.json keeps the running cadence, warns once per failure without quoting the file, and recovers when fixed", () => {
    const path = join(dir, "config.json");
    const store = new SettingsStore(path);
    const activity = fakePoller(1000); const identity = fakePoller(5000);
    const log = vi.fn(); const warn = vi.fn();
    const f = followPollIntervals({ seat: [activity], identity: [identity], store, log, warn });
    try {
      store.set(SEAT as never, "2000");
      f.check();
      expect(activity.runningIntervalMs()).toBe(2000);

      // A hand edit that leaves the file unterminated, with a value that must never reach the log.
      writeFileSync(path, '{"daemon":{"seatPollIntervalMs":1500,"note":"not-for-the-log"');
      f.check(); f.check(); f.check();
      expect(activity.runningIntervalMs()).toBe(2000);
      expect(identity.runningIntervalMs()).toBe(5000);
      expect(warn).toHaveBeenCalledTimes(1);
      const first = String(warn.mock.calls[0]![0]);
      expect(first).toContain("config.json could not be read");
      expect(first).toContain("is malformed");
      expect(first).toContain("seat polls stay at 2000 ms and identity polls at 5000 ms");
      expect(first).not.toContain("not-for-the-log");

      // A different broken file is a new failure, reported again once.
      writeFileSync(path, '{"daemon":{"seatPollIntervalMs":');
      f.check(); f.check();
      expect(warn).toHaveBeenCalledTimes(2);

      writeFileSync(path, JSON.stringify({ daemon: { seatPollIntervalMs: 1500 } }));
      f.check();
      expect(activity.runningIntervalMs()).toBe(1500);
      expect(log).toHaveBeenCalledWith("[poll settings] config.json can be read again; the poll settings follow it from now on");
      expect(warn).toHaveBeenCalledTimes(2);
    } finally { f.stop(); }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a config folder the daemon can't search keeps the running cadence and says why, once, until it can", () => {
      const store = new SettingsStore(join(dir, "config.json"));
      const activity = fakePoller(1000); const identity = fakePoller(5000);
      const log = vi.fn(); const warn = vi.fn();
      const f = followPollIntervals({ seat: [activity], identity: [identity], store, log, warn });
      try {
        store.set(SEAT as never, "2000");
        const savedAt = new Date("2026-01-01T00:00:00Z");
        utimesSync(store.configPath, savedAt, savedAt);
        f.check();
        expect(activity.runningIntervalMs()).toBe(2000);

        chmodSync(dir, 0o600);  // no search permission: config.json can't even be stat'ed
        f.check(); f.check(); f.check();
        expect(activity.runningIntervalMs()).toBe(2000);
        expect(warn).toHaveBeenCalledTimes(1);
        const first = String(warn.mock.calls[0]![0]);
        expect(first).toContain("config.json could not be read (EACCES");
        expect(first).toContain("seat polls stay at 2000 ms and identity polls at 5000 ms");

        chmodSync(dir, 0o700);
        f.check();
        expect(log).toHaveBeenCalledWith("[poll settings] config.json can be read again; the poll settings follow it from now on");
        const beforeEdit = statSync(store.configPath);
        store.set(SEAT as never, "1500");
        // Force the equal-size, equal-mtime case rather than hoping this write crosses a filesystem tick.
        utimesSync(store.configPath, beforeEdit.atime, beforeEdit.mtime);
        f.check();
        expect(activity.runningIntervalMs()).toBe(1500);
        expect(warn).toHaveBeenCalledTimes(1);
      } finally { chmodSync(dir, 0o700); f.stop(); }
    });
});

describe("a cadence change on the running pollers", () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  type Svc = {
    start(db: never, ms?: number): void; stop(): void; runningIntervalMs(): number | null; setPollIntervalMs(ms: number): void;
  };
  const counted = (proto: object) => {
    const svc = Object.create(proto) as Svc;
    const calls = { n: 0 };
    (svc as unknown as { pollAllRunningTmuxSeats: () => Promise<void> }).pollAllRunningTmuxSeats = async () => { calls.n++; };
    return { svc, calls };
  };

  it.each([
    ["seat-activity sampler", SeatActivityService.prototype],
    ["structural poller", SeatStructuralActivityService.prototype],
  ])("the %s runs one timer at the new cadence, however many changes came before", (_name, proto) => {
    vi.useFakeTimers();
    const { svc, calls } = counted(proto);
    svc.start({} as never, 1000);
    expect(svc.runningIntervalMs()).toBe(1000);
    for (const ms of [2000, 1500, 2000, 1500, 1000, 2000]) svc.setPollIntervalMs(ms);
    expect(svc.runningIntervalMs()).toBe(2000);
    vi.advanceTimersByTime(60_000);
    expect(calls.n).toBe(30);
    svc.stop();
    expect(svc.runningIntervalMs()).toBeNull();
    svc.setPollIntervalMs(1000);
    vi.advanceTimersByTime(60_000);
    expect(calls.n).toBe(30);
    expect(svc.runningIntervalMs()).toBeNull();
  });

  it("the seat-activity sampler's sampling authority window follows the cadence", () => {
    vi.useFakeTimers();
    const { svc } = counted(SeatActivityService.prototype);
    svc.start({} as never, 1000);
    svc.setPollIntervalMs(2000);
    expect((svc as unknown as { samplingAuthorityWindowMs: number }).samplingAuthorityWindowMs).toBe(Math.max(SAMPLING_AUTHORITY_WINDOW_MS, 6000));
    svc.stop();
  });

  it("a seat poller's sweep in flight blocks the new cadence's ticks until it ends, so two sweeps never overlap", async () => {
    vi.useFakeTimers();
    const svc = Object.create(SeatStructuralActivityService.prototype) as Svc & { sweeping: boolean };
    const prepare = vi.fn(() => ({ all: () => [] }));
    svc.sweeping = true;  // a sweep started at the old cadence and still running
    svc.start({ prepare } as never, 1000);
    svc.setPollIntervalMs(2000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(prepare).not.toHaveBeenCalled();
    svc.stop();
  });

  it("the identity reconciler keeps the sweep in flight, starts no second one beside it, then sweeps at the new cadence", async () => {
    vi.useFakeTimers();
    const svc = Object.create(SeatIdentityReconciler.prototype) as Omit<Svc, "start"> & {
      start(ms?: number): void; generation: number; reconciling: boolean; reconcileSweep: (g: number) => Promise<void>;
      computeBackgroundWorkUnknown: () => unknown;
    };
    svc.generation = 0;
    svc.reconciling = false;
    svc.computeBackgroundWorkUnknown = () => null;
    let started = 0;
    let finishFirst: (() => void) | undefined;
    // The first sweep hangs on its reads; later ones finish at once.
    svc.reconcileSweep = () => { started++; return started === 1 ? new Promise<void>((resolve) => { finishFirst = resolve; }) : Promise.resolve(); };
    svc.start(5000);
    await vi.advanceTimersByTimeAsync(5000);
    expect(started).toBe(1);

    for (const ms of [10_000, 30_000, 10_000]) svc.setPollIntervalMs(ms);
    expect(svc.generation).toBe(0);  // the sweep in flight isn't fenced off, as stop() would
    await vi.advanceTimersByTimeAsync(60_000);
    expect(started).toBe(1);  // every tick that came due while it ran was skipped

    finishFirst!();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(started).toBe(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(started).toBe(5);  // one timer, every 10 s
    svc.stop();
    expect(svc.runningIntervalMs()).toBeNull();
  });
});

describe("GET /api/ps/resources shows each poll setting beside the cadence in use", () => {
  it("reports the saved setting, its source and the running cadence", async () => {
    const db = createFullTestDb();
    const dir = mkdtempSync(join(tmpdir(), "live-poll-ps-"));
    vi.stubEnv("OPENRIG_SEAT_POLL_INTERVAL_MS", "");
    vi.stubEnv("OPENRIG_IDENTITY_POLL_INTERVAL_MS", "");
    try {
      const store = new SettingsStore(join(dir, "config.json"));
      store.set(SEAT as never, "2000");
      const app = new Hono();
      app.use("*", async (c, next) => {
        c.set("psProjectionService" as never, new PsProjectionService({ db }) as never);
        c.set("settingsStore" as never, store);
        c.set("seatActivityService" as never, { runningIntervalMs: () => 1000 });
        c.set("seatIdentityReconciler" as never, { runningIntervalMs: () => 5000 });
        await next();
      });
      app.route("/api/ps", psRoutes);
      const body = await (await app.request("/api/ps/resources")).json() as { polls: unknown };
      expect(body.polls).toEqual({
        seatActivity: { configuredMs: 2000, source: "file", runningMs: 1000 },
        seatIdentity: { configuredMs: 5000, source: "default", runningMs: 5000 },
      });

      // An unreadable config.json: the running cadence is still reported, with the store's reason and none of the file.
      writeFileSync(join(dir, "config.json"), '{"daemon":{"note":"not-for-the-output"');
      const broken = await (await app.request("/api/ps/resources")).json() as { polls: Record<string, { configuredMs: unknown; runningMs: number; unreadable?: string }> };
      expect(broken.polls.seatActivity).toMatchObject({ configuredMs: null, runningMs: 1000 });
      expect(broken.polls.seatActivity.unreadable).toContain("is malformed");
      expect(JSON.stringify(broken.polls)).not.toContain("not-for-the-output");
    } finally {
      vi.unstubAllEnvs();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
