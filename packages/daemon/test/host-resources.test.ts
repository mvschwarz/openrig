import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CpuInfo } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import {
  HOST_CPU_SAMPLE_INTERVAL_MS,
  HOST_CPU_STALE_AFTER_MS,
  HostCpuSampler,
  HostResources,
  readHostMemory,
  readHostStorage,
  type StorageFs,
} from "../src/domain/host-resources.js";
import { psRoutes } from "../src/routes/ps.js";
import { PsProjectionService } from "../src/domain/ps-projection.js";
import { createFullTestDb } from "./helpers/test-app.js";

const cpu = (user: number, idle: number, extra: Partial<CpuInfo["times"]> = {}): CpuInfo =>
  ({ model: "fixture", speed: 1, times: { user, nice: 0, sys: 0, idle, irq: 0, ...extra } });

/** A sampler driven by hand: each sample() reads the next frame, at the next clock tick. */
function handSampler(frames: CpuInfo[][]) {
  let frame = 0;
  let wall = Date.parse("2026-12-04T09:00:00.000Z");
  let mono = 1_000;
  const readCpus = vi.fn(() => frames[Math.min(frame, frames.length - 1)]!);
  const sampler = new HostCpuSampler({ readCpus, now: () => wall, monotonicNow: () => mono, autoStart: false });
  const step = (ms = HOST_CPU_SAMPLE_INTERVAL_MS) => { sampler.sample(); frame += 1; wall += ms; mono += ms; };
  return { sampler, readCpus, step, advance: (ms: number) => { wall += ms; mono += ms; } };
}

describe("HostCpuSampler", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("is null until two readings exist, then the busy share of every CPU's time over the dated interval", () => {
    const { sampler, step } = handSampler([[cpu(0, 0), cpu(0, 0)], [cpu(300, 700), cpu(100, 900)]]);
    expect(sampler.read()).toEqual({ busyPercent: null, from: null, to: null, unavailable: "first-sample-pending" });
    step();
    expect(sampler.read()).toEqual({ busyPercent: null, from: null, to: null, unavailable: "first-sample-pending" });
    step();
    // 400 ms busy of 2,000 ms across both CPUs: 20%, not a load average.
    expect(sampler.read()).toEqual({ busyPercent: 20, from: "2026-12-04T09:00:00.000Z", to: "2026-12-04T09:00:05.000Z", unavailable: null });
  });

  it("counts nice, sys and irq as busy, and only idle as idle", () => {
    const { sampler, step } = handSampler([[cpu(0, 0)], [cpu(100, 600, { nice: 100, sys: 100, irq: 100 })]]);
    step(); step();
    expect(sampler.read().busyPercent).toBe(40);
  });

  it("reports no-cpu-counters, never 0, when the OS gives no CPU data", () => {
    const { sampler, step } = handSampler([[], []]);
    step(); step();
    expect(sampler.read()).toEqual({ busyPercent: null, from: null, to: null, unavailable: "no-cpu-counters" });
  });

  it("reports a failed reading after a valid measurement as no-cpu-counters, never as the last value, until counters return", () => {
    // A genuine 0% (only idle moved), then the OS gives no counters, then they come back.
    const { sampler, step } = handSampler([[cpu(0, 0)], [cpu(0, 1000)], [], [cpu(0, 2000)]]);
    step(); step();
    expect(sampler.read()).toEqual({ busyPercent: 0, from: "2026-12-04T09:00:00.000Z", to: "2026-12-04T09:00:05.000Z", unavailable: null });
    step();
    expect(sampler.read()).toEqual({ busyPercent: null, from: "2026-12-04T09:00:00.000Z", to: "2026-12-04T09:00:05.000Z", unavailable: "no-cpu-counters" });
    step();
    // Measured again from the last good reading, across the failed one.
    expect(sampler.read()).toEqual({ busyPercent: 0, from: "2026-12-04T09:00:05.000Z", to: "2026-12-04T09:00:15.000Z", unavailable: null });
  });

  it("starts a new baseline when the CPU set changes or a counter goes backwards, keeping the last measurement", () => {
    const { sampler, step } = handSampler([
      [cpu(0, 0)], [cpu(500, 500)], // 50%
      [cpu(500, 500), cpu(0, 0)], // a CPU came online: new baseline
      [cpu(400, 900), cpu(10, 10)], // counter went backwards: new baseline
      [cpu(500, 1700), cpu(10, 110)], // 100 busy of 1,000: 10%
    ]);
    step(); step();
    expect(sampler.read().busyPercent).toBe(50);
    step();
    expect(sampler.read().busyPercent).toBe(50);
    step();
    expect(sampler.read().busyPercent).toBe(50);
    step();
    expect(sampler.read().busyPercent).toBe(10);
  });

  it("ignores a reading whose counters didn't move", () => {
    const { sampler, step } = handSampler([[cpu(0, 0)], [cpu(0, 0)]]);
    step(); step();
    expect(sampler.read().unavailable).toBe("first-sample-pending");
  });

  it("marks an old measurement stale, keeping its dates, rather than serving it as current", () => {
    const { sampler, step, advance } = handSampler([[cpu(0, 0)], [cpu(250, 750)]]);
    step(); step();
    advance(HOST_CPU_STALE_AFTER_MS + 1);
    expect(sampler.read()).toEqual({ busyPercent: null, from: "2026-12-04T09:00:00.000Z", to: "2026-12-04T09:00:05.000Z", unavailable: "stale" });
  });

  it("samples at start and then on its own interval, so a read never samples", () => {
    vi.useFakeTimers();
    const readCpus = vi.fn(() => [cpu(Date.now(), Date.now())]);
    const sampler = new HostCpuSampler({ readCpus });
    expect(readCpus).toHaveBeenCalledTimes(1);
    sampler.read(); sampler.read();
    expect(readCpus).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(HOST_CPU_SAMPLE_INTERVAL_MS);
    expect(readCpus).toHaveBeenCalledTimes(2);
    sampler.stop();
    vi.advanceTimersByTime(HOST_CPU_SAMPLE_INTERVAL_MS * 3);
    expect(readCpus).toHaveBeenCalledTimes(2);
  });
});

describe("readHostMemory", () => {
  it("reports total and free in bytes with what free means on the platform", () => {
    const linux = readHostMemory({ total: () => 8 * 2 ** 30, free: () => 3 * 2 ** 30 }, "linux");
    expect(linux).toMatchObject({ totalBytes: 8 * 2 ** 30, freeBytes: 3 * 2 ** 30, unavailable: null });
    expect(linux.note).toContain("MemAvailable");
    expect(readHostMemory({ total: () => 1, free: () => 1 }, "darwin").note).toContain("reclaimable cache isn't included");
  });

  it("reports a figure the OS didn't give (libuv's 0, or a throw) as null, never 0", () => {
    expect(readHostMemory({ total: () => 8, free: () => 0 }, "linux")).toMatchObject({ totalBytes: 8, freeBytes: null, unavailable: "not-reported" });
    expect(readHostMemory({ total: () => { throw new Error("no"); }, free: () => 4 }, "linux")).toMatchObject({ totalBytes: null, freeBytes: 4, unavailable: "not-reported" });
  });
});

describe("readHostStorage", () => {
  const fsWith = (devs: Record<string, number>, fail: Record<string, string> = {}): StorageFs => ({
    stat: async (p) => { if (fail[p]) throw new Error(fail[p]); return { dev: devs[p]! }; },
    statfs: async (p) => { if (fail[p]) throw new Error(fail[p]); return { bsize: 4096, blocks: devs[p]! * 1000, bavail: devs[p]! * 100 }; },
  });

  it("names one filesystem when the home and the database share it", async () => {
    expect(await readHostStorage({ openrigHome: "/h", database: "/h/openrig.sqlite" }, fsWith({ "/h": 1, "/h/openrig.sqlite": 1 }))).toEqual([
      { holds: ["openrig-home", "database"], paths: ["/h", "/h/openrig.sqlite"], totalBytes: 4096 * 1000, availableBytes: 4096 * 100, unavailable: null },
    ]);
  });

  it("labels each filesystem when they differ, rather than one disk for both", async () => {
    expect(await readHostStorage({ openrigHome: "/h", database: "/d/openrig.sqlite" }, fsWith({ "/h": 1, "/d/openrig.sqlite": 2 }))).toEqual([
      { holds: ["openrig-home"], paths: ["/h"], totalBytes: 4096 * 1000, availableBytes: 4096 * 100, unavailable: null },
      { holds: ["database"], paths: ["/d/openrig.sqlite"], totalBytes: 4096 * 2000, availableBytes: 4096 * 200, unavailable: null },
    ]);
  });

  it("reports a failed statfs with its reason, and still measures the other path", async () => {
    expect(await readHostStorage({ openrigHome: "/h", database: "/d/openrig.sqlite" },
      fsWith({ "/h": 1 }, { "/d/openrig.sqlite": "ENOENT: no such file or directory" }))).toEqual([
      { holds: ["openrig-home"], paths: ["/h"], totalBytes: 4096 * 1000, availableBytes: 4096 * 100, unavailable: null },
      { holds: ["database"], paths: ["/d/openrig.sqlite"], totalBytes: null, availableBytes: null, unavailable: "statfs-failed", detail: "ENOENT: no such file or directory" },
    ]);
  });

  it("says an in-memory database has no filesystem", async () => {
    const entries = await readHostStorage({ openrigHome: "/h", database: ":memory:" }, fsWith({ "/h": 1 }));
    expect(entries).toContainEqual({ holds: ["database"], paths: [null], totalBytes: null, availableBytes: null, unavailable: "in-memory-database" });
  });

  it("measures a real home and database file on this machine", async () => {
    const home = mkdtempSync(join(tmpdir(), "host-resources-"));
    try {
      writeFileSync(join(home, "openrig.sqlite"), "");
      const [entry, ...rest] = await readHostStorage({ openrigHome: home, database: join(home, "openrig.sqlite") });
      expect(rest).toEqual([]);
      expect(entry!.holds).toEqual(["openrig-home", "database"]);
      expect(entry!.totalBytes).toBeGreaterThan(0);
      expect(entry!.availableBytes).toBeGreaterThan(0);
      expect(entry!.availableBytes!).toBeLessThanOrEqual(entry!.totalBytes!);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});

describe("GET /api/ps/resources", () => {
  function app(hostResources?: HostResources) {
    const db = createFullTestDb();
    const a = new Hono();
    a.use("*", async (c, next) => {
      c.set("psProjectionService" as never, new PsProjectionService({ db }) as never);
      c.set("hostResources" as never, hostResources as never);
      await next();
    });
    a.route("/api/ps", psRoutes);
    return { app: a, close: () => db.close() };
  }

  it("adds CPU, memory and storage beside every existing field, without sampling during the request", async () => {
    const home = mkdtempSync(join(tmpdir(), "host-resources-route-"));
    const { sampler, readCpus, step } = handSampler([[cpu(0, 0)], [cpu(100, 300)]]);
    step(); step();
    const { app: a, close } = app(new HostResources({ openrigHome: home, database: ":memory:" }, sampler));
    try {
      const before = readCpus.mock.calls.length;
      const res = await a.request("/api/ps/resources");
      expect(res.status).toBe(200);
      const body = await res.json() as Record<string, unknown>;
      expect(Object.keys(body)).toEqual(expect.arrayContaining(["sampledAt", "cpuCount", "loadAverage", "loadPerCpu", "runningSeats", "capture", "cpu", "memory", "storage"]));
      expect(body.cpu).toEqual({ busyPercent: 25, from: "2026-12-04T09:00:00.000Z", to: "2026-12-04T09:00:05.000Z", unavailable: null });
      expect(body.memory).toMatchObject({ totalBytes: expect.any(Number), note: expect.any(String) });
      expect(body.storage).toEqual(expect.arrayContaining([expect.objectContaining({ holds: ["openrig-home"], paths: [home], unavailable: null })]));
      expect(readCpus.mock.calls.length).toBe(before);
    } finally { close(); rmSync(home, { recursive: true, force: true }); }
  });

  it("keeps the existing response when the daemon has no sampler", async () => {
    const { app: a, close } = app();
    try {
      const body = await (await a.request("/api/ps/resources")).json() as Record<string, unknown>;
      expect(body).toHaveProperty("cpuCount");
      expect(body).not.toHaveProperty("cpu");
      expect(body).not.toHaveProperty("memory");
      expect(body).not.toHaveProperty("storage");
    } finally { close(); }
  });
});
