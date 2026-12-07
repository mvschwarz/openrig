import { stat, statfs } from "node:fs/promises";
import { cpus, freemem, platform, totalmem, type CpuInfo } from "node:os";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";

/**
 * The host's CPU, memory and storage, as `GET /api/ps/resources` reports them.
 *
 * A value the system couldn't measure is `null` with the reason in `unavailable`, never 0.
 */

/** How often the CPU counters are read. One `os.cpus()` call per interval is the sampler's whole cost. */
export const HOST_CPU_SAMPLE_INTERVAL_MS = 5_000;
/** A CPU measurement this old means the sampler stopped running (a stalled event loop, a stopped sampler). */
export const HOST_CPU_STALE_AFTER_MS = 3 * HOST_CPU_SAMPLE_INTERVAL_MS;

export interface HostCpu {
  /** The share of every logical CPU's time spent busy between `from` and `to`, 0-100. */
  busyPercent: number | null;
  from: string | null;
  to: string | null;
  /**
   * Why `busyPercent` is null: `first-sample-pending` (fewer than two readings yet), `no-cpu-counters` (the latest
   * reading gave none), or `stale` (the last measurement is older than three intervals). With a measurement before
   * either of the last two, `from` and `to` still date it.
   */
  unavailable: "first-sample-pending" | "no-cpu-counters" | "stale" | null;
}

interface CpuSample { times: CpuInfo["times"][]; at: number; monotonicAt: number }
interface CpuMeasurement { busyPercent: number; from: number; to: number; monotonicTo: number }

export interface HostCpuSamplerOptions {
  readCpus?: () => CpuInfo[];
  now?: () => number;
  monotonicNow?: () => number;
  intervalMs?: number;
  /** Default true. Tests pass false and call `sample()` themselves. */
  autoStart?: boolean;
}

/** Reads the CPU counters on its own unref'd interval, so a request only reads the cached measurement. */
export class HostCpuSampler {
  private readonly readCpus: () => CpuInfo[];
  private readonly now: () => number;
  private readonly monotonicNow: () => number;
  private readonly intervalMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private baseline: CpuSample | null = null;
  private measurement: CpuMeasurement | null = null;
  private noCounters = false;

  constructor(opts: HostCpuSamplerOptions = {}) {
    this.readCpus = opts.readCpus ?? cpus;
    this.now = opts.now ?? Date.now;
    this.monotonicNow = opts.monotonicNow ?? (() => performance.now());
    this.intervalMs = opts.intervalMs ?? HOST_CPU_SAMPLE_INTERVAL_MS;
    if (opts.autoStart !== false) this.start();
  }

  start(): void {
    if (this.timer) return;
    this.sample();
    this.timer = setInterval(() => this.sample(), this.intervalMs);
    // A measurement must never keep the daemon alive on its own.
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One reading. Busy is user + nice + sys + irq; on Linux the counters leave out iowait and steal (libuv). */
  sample(): void {
    let infos: CpuInfo[];
    try { infos = this.readCpus(); } catch { infos = []; }
    const times = infos.map((info) => info.times);
    if (times.length === 0 || !times.every((t) => [t.user, t.nice, t.sys, t.idle, t.irq].every(Number.isFinite))) {
      this.noCounters = true;
      return;
    }
    this.noCounters = false;
    const next: CpuSample = { times, at: this.now(), monotonicAt: this.monotonicNow() };
    const previous = this.baseline;
    this.baseline = next;
    // A changed CPU set or a counter that went backwards starts a new baseline; the last measurement stands until stale.
    if (!previous || previous.times.length !== times.length) return;
    let busy = 0;
    let total = 0;
    for (let i = 0; i < times.length; i += 1) {
      const a = previous.times[i]!;
      const b = times[i]!;
      const deltas = [b.user - a.user, b.nice - a.nice, b.sys - a.sys, b.irq - a.irq, b.idle - a.idle];
      if (deltas.some((d) => d < 0)) return;
      busy += deltas[0]! + deltas[1]! + deltas[2]! + deltas[3]!;
      total += deltas[0]! + deltas[1]! + deltas[2]! + deltas[3]! + deltas[4]!;
    }
    if (total <= 0) return;
    this.measurement = {
      busyPercent: Math.round((busy / total) * 1000) / 10,
      from: previous.at, to: next.at, monotonicTo: next.monotonicAt,
    };
  }

  read(): HostCpu {
    const m = this.measurement;
    if (!m) return { busyPercent: null, from: null, to: null, unavailable: this.noCounters ? "no-cpu-counters" : "first-sample-pending" };
    const dated = { from: new Date(m.from).toISOString(), to: new Date(m.to).toISOString() };
    // The latest reading failed: the last measurement stays dated, but isn't served as current.
    if (this.noCounters) return { busyPercent: null, ...dated, unavailable: "no-cpu-counters" };
    if (this.monotonicNow() - m.monotonicTo > HOST_CPU_STALE_AFTER_MS) return { busyPercent: null, ...dated, unavailable: "stale" };
    return { busyPercent: m.busyPercent, ...dated, unavailable: null };
  }
}

export interface HostMemory {
  totalBytes: number | null;
  freeBytes: number | null;
  /** What `freeBytes` counts on this platform. */
  note: string;
  /** `not-reported`: the OS gave no figure for a value that's null. */
  unavailable: "not-reported" | null;
}

const FREE_MEMORY_NOTE: Record<string, string> = {
  linux: "free is the kernel's estimate of memory available to new programs (MemAvailable), reclaimable cache included; on a kernel that doesn't report MemAvailable, it's free RAM only",
  darwin: "free counts free pages only; memory macOS holds as reclaimable cache isn't included, so it reads lower than what programs can get",
};

/** libuv returns 0 when it can't read a figure, so a 0 here is reported as unknown. */
export function readHostMemory(read: { total: () => number; free: () => number } = { total: totalmem, free: freemem },
  os: string = platform()): HostMemory {
  const value = (get: () => number) => { try { const n = get(); return Number.isFinite(n) && n > 0 ? n : null; } catch { return null; } };
  const totalBytes = value(read.total);
  const freeBytes = value(read.free);
  const note = `${FREE_MEMORY_NOTE[os] ?? "free is the physical memory the operating system reports as free"}; total is the machine's memory, not a container's or service's limit`;
  return { totalBytes, freeBytes, note, unavailable: totalBytes === null || freeBytes === null ? "not-reported" : null };
}

export type StoredItem = "openrig-home" | "database";

export interface HostStorage {
  /** What OpenRig keeps on this filesystem, each with the path measured (`paths[i]` is where `holds[i]` lives). */
  holds: StoredItem[];
  paths: (string | null)[];
  totalBytes: number | null;
  /** Free space OpenRig's user can write (statfs `bavail`). */
  availableBytes: number | null;
  unavailable: "in-memory-database" | "statfs-failed" | null;
  detail?: string;
}

export interface HostStoragePaths { openrigHome: string; database: string }

export interface StorageFs {
  stat: (path: string) => Promise<{ dev: number }>;
  statfs: (path: string) => Promise<{ bsize: number; blocks: number; bavail: number }>;
}

/** The capacity of each filesystem that holds OpenRig's home or its database, not the size of either. */
export async function readHostStorage(paths: HostStoragePaths, fs: StorageFs = { stat, statfs }): Promise<HostStorage[]> {
  const items: { what: StoredItem; path: string }[] = [{ what: "openrig-home", path: resolve(paths.openrigHome) }];
  const entries: HostStorage[] = [];
  if (paths.database === ":memory:" || paths.database === "") {
    entries.push({ holds: ["database"], paths: [null], totalBytes: null, availableBytes: null, unavailable: "in-memory-database" });
  } else {
    items.push({ what: "database", path: resolve(paths.database) });
  }
  const measured = await Promise.all(items.map(async (item) => {
    try {
      const [st, fsInfo] = await Promise.all([fs.stat(item.path), fs.statfs(item.path)]);
      return { ...item, dev: st.dev, totalBytes: fsInfo.blocks * fsInfo.bsize, availableBytes: fsInfo.bavail * fsInfo.bsize };
    } catch (error) {
      return { ...item, error: (error as Error).message.slice(0, 200) };
    }
  }));
  const byDevice = new Map<number, HostStorage>();
  for (const m of measured) {
    if ("error" in m) {
      entries.push({ holds: [m.what], paths: [m.path], totalBytes: null, availableBytes: null, unavailable: "statfs-failed", detail: m.error });
      continue;
    }
    const same = byDevice.get(m.dev);
    if (same) { same.holds.push(m.what); same.paths.push(m.path); continue; }
    const entry: HostStorage = { holds: [m.what], paths: [m.path], totalBytes: m.totalBytes, availableBytes: m.availableBytes, unavailable: null };
    byDevice.set(m.dev, entry);
    entries.push(entry);
  }
  return entries;
}

export interface HostResourceReading { cpu: HostCpu; memory: HostMemory; storage: HostStorage[] }

/** One per daemon: the CPU sampler plus the paths whose filesystems are measured. */
export class HostResources {
  constructor(readonly paths: HostStoragePaths, readonly cpu: HostCpuSampler = new HostCpuSampler()) {}

  async read(): Promise<HostResourceReading> {
    return { cpu: this.cpu.read(), memory: readHostMemory(), storage: await readHostStorage(this.paths) };
  }

  stop(): void { this.cpu.stop(); }
}
