// Observation only, for the macOS CI daemon job: what the running invocation had (CPU, Node, Vitest, worker settings)
// and how many test files its workers actually held at once. It prints an allowlist of facts, no environment dump,
// token or path, and never changes the run: every hook catches its own errors.
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import os from "node:os";
import { performance } from "node:perf_hooks";
import type { Reporter, TestModule, Vitest } from "vitest/node";

const log = (what: string, facts: Record<string, unknown>): void => {
  try { process.stdout.write(`[openrig-ci-observe] ${what} ${JSON.stringify(facts)}\n`); } catch { /* observation only */ }
};

/** macOS ptys in use (the /dev/ttysNNN nodes its allocator makes), which the real-tmux files consume; null elsewhere. */
const ptysInUse = (): number | null => {
  try { return os.platform() === "darwin" ? readdirSync("/dev").filter(name => /^ttys\d{3}$/.test(name)).length : null; }
  catch { return null; }
};

export default class CiWorkerObserver implements Reporter {
  private readonly started = new Map<string, number>();
  private readonly spans: Array<[number, number]> = [];
  private readonly ptys = { start: ptysInUse(), peak: ptysInUse() };

  private samplePtys(): void {
    const now = ptysInUse();
    if (now !== null && (this.ptys.peak === null || now > this.ptys.peak)) this.ptys.peak = now;
  }

  onInit(vitest: Vitest): void {
    try {
      const cpus = os.cpus().length;
      const available = typeof os.availableParallelism === "function" ? os.availableParallelism() : null;
      const n = available ?? cpus;
      const config = vitest.config;
      // Vitest 5.1.2's own rule (getDefaultMaxWorkers in its config chunk): the project's maxWorkers, else the root's,
      // else max(n - 1, 1) outside watch mode. Derived here from the same inputs; the pool's own value isn't exposed.
      const derived = (projectMax: number | undefined): number =>
        projectMax || config.maxWorkers || (config.watch ? Math.max(Math.floor(n / 2), 1) : Math.max(n - 1, 1));
      log("invocation", {
        platform: os.platform(), arch: os.arch(), osRelease: os.release(), node: process.version, vitest: vitest.version,
        cpus, availableParallelism: available,
        pool: config.pool, maxWorkers: config.maxWorkers ?? null, fileParallelism: config.fileParallelism ?? null,
        watch: config.watch, vitestMaxWorkersEnv: process.env.VITEST_MAX_WORKERS ?? null,
        projects: vitest.projects.map(project => ({
          name: project.name || "(root)", pool: project.config.pool, maxWorkers: project.config.maxWorkers ?? null,
          fileParallelism: project.config.fileParallelism ?? null, derivedMaxWorkers: derived(project.config.maxWorkers),
        })),
      });
    } catch (error) {
      log("invocation-unavailable", { error: String(error).slice(0, 160) });
    }
  }

  // Vitest reports a module as queued when a worker begins it (before its import) and ended when its tests finish, so
  // the time between is a worker holding that file.
  onTestModuleQueued(testModule: TestModule): void {
    try { this.started.set(testModule.id, performance.now()); this.samplePtys(); } catch { /* observation only */ }
  }

  onTestModuleEnd(testModule: TestModule): void {
    try {
      const start = this.started.get(testModule.id);
      if (start !== undefined) this.spans.push([start, performance.now()]);
      this.samplePtys();
    } catch { /* observation only */ }
  }

  onTestRunEnd(): void {
    try {
      const events = this.spans.flatMap(([a, b]) => [[a, 1], [b, -1]] as Array<[number, number]>)
        .sort((x, y) => x[0] - y[0] || x[1] - y[1]);
      let current = 0, peak = 0, last = events[0]?.[0] ?? 0;
      const seconds: Record<number, number> = {};
      for (const [at, step] of events) {
        seconds[current] = (seconds[current] ?? 0) + (at - last) / 1000;
        last = at; current += step; peak = Math.max(peak, current);
      }
      const rounded = Object.fromEntries(Object.entries(seconds).map(([k, v]) => [k, Math.round(v)]));
      let ptyLimit: number | null = null;
      try { if (os.platform() === "darwin") ptyLimit = Number(execFileSync("sysctl", ["-n", "kern.tty.ptmx_max"], { encoding: "utf8", timeout: 5000 }).trim()); }
      catch { /* observation only */ }
      log("observed", { files: this.spans.length, peakFilesHeldAtOnce: peak, secondsAtFilesHeld: rounded,
        // Ptys in use this run, read only as each file starts and ends: the highest count seen at those moments, against
        // the limit. A brief rise between two readings isn't in it, and it says nothing about earlier runs.
        ptys: { atStart: this.ptys.start, peakSampled: this.ptys.peak, atEnd: ptysInUse(), limit: ptyLimit } });
    } catch (error) {
      log("observed-unavailable", { error: String(error).slice(0, 160) });
    }
  }
}
