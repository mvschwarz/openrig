import { monitorEventLoopDelay, performance, type EventLoopUtilization } from "node:perf_hooks";

/**
 * OPR.0.4.3.21 — daemon event-loop health instrumentation.
 *
 * A daemon can be alive + listening (PID up, port bound) yet have a WEDGED /
 * starved event loop (~100% CPU) so it cannot service requests — `/healthz`
 * goes silent because it runs on the same loop. This monitor is the cheap
 * wedge detector: a continuously-enabled libuv-timer delay histogram
 * (monitorEventLoopDelay) plus a `lastTickAt` timestamp refreshed by a cheap
 * unref'd interval. A starving loop stops firing the interval, so
 * `lastTickAgeMs` grows without bound — the deterministic stall signal.
 *
 * Reuse-first (ponytail): all instrumentation is Node's own `perf_hooks`; no
 * new external primitive. Exposed via the existing `/healthz` surface.
 */

// ---------------------------------------------------------------------------
// Named thresholds (PROVEN by tests — see event-loop-monitor.test.ts and the
// backend stress proof). No magic numbers: every constant below is anchored to
// the daemon's EXISTING, already-proven 250 ms healthz-probe bound
// (packages/cli/src/daemon-lifecycle.ts HEALTHZ_PROBE_TIMEOUT_MS) so the
// event-loop verdict and the CLI's healthz timeout agree on what "starved"
// means, rather than inventing a fresh number.
// ---------------------------------------------------------------------------

/**
 * Histogram sampling resolution (ms). Node's default for
 * monitorEventLoopDelay; fine enough to catch sub-second stalls at negligible
 * (libuv-timer) overhead.
 */
export const EVENT_LOOP_DELAY_RESOLUTION_MS = 10;

/**
 * How often `lastTickAt` is refreshed (ms). 4 Hz is cheap; a wedged loop stops
 * firing this interval, so `lastTickAgeMs` becomes the deterministic stall
 * signal (it grows in real time while the loop is blocked).
 */
export const EVENT_LOOP_TICK_INTERVAL_MS = 250;

/**
 * Mean event-loop delay (ms) at/above which the loop is considered starved.
 * Anchored to the existing 250 ms healthz-probe timeout: a loop whose mean
 * scheduling delay reaches the probe timeout will start FAILING healthz, so
 * this is the coherent boundary already lived-in by the codebase.
 */
export const EVENT_LOOP_LAG_UNHEALTHY_MS = 250;

/**
 * `lastTickAgeMs` (ms) at/above which the loop is considered stalled. 4x the
 * tick interval — an unambiguous stall (four missed ticks), well clear of
 * scheduler jitter, and equal to the healthz retry envelope so a stall this
 * long is one the operator would already be seeing as an unresponsive daemon.
 */
export const LAST_TICK_STALE_MS = 1000;

/**
 * The stress-proof bound: under route load `/healthz` MUST answer within this
 * many ms. Same 250 ms anchor — if healthz can't answer within the probe
 * timeout, the CLI already reports the daemon unresponsive, so the proof holds
 * the hot paths to that same responsiveness contract.
 */
export const HEALTHZ_RESPONSIVENESS_BUDGET_MS = 250;

/**
 * Length (ms) of the recent window reported as `recent` on `/healthz`. Ten minutes is twice a five-minute poll, so
 * consecutive polls overlap and a gap between them is not lost; the 250 ms tick interval would make 40 ticks only 10 s.
 */
export const EVENT_LOOP_RECENT_WINDOW_MS = 600_000;

/** Upper bound on the interval ring, so an unusually small `tickIntervalMs` cannot ask for a huge allocation. */
const RECENT_RING_MAX_INTERVALS = 65_536;

export interface EventLoopHealthInput {
  lagMeanMs: number;
  lastTickAgeMs: number;
}

/**
 * Pure health verdict over the two thresholds. Kept pure + exported so the
 * exact boundaries are unit-provable without depending on real event-loop
 * timing (which is inherently non-deterministic).
 */
export function evaluateEventLoopHealthy(input: EventLoopHealthInput): boolean {
  return input.lagMeanMs < EVENT_LOOP_LAG_UNHEALTHY_MS
    && input.lastTickAgeMs < LAST_TICK_STALE_MS;
}

/**
 * How the loop behaved over the last {@link EVENT_LOOP_RECENT_WINDOW_MS}, and how much of it was seen. Missing data is
 * `null`, never 0: a window that was not observed must not read as a quiet one.
 */
export interface EventLoopRecent {
  /** The window length (ms). */
  windowMs: number;
  /** How long the monitor has run since `start()`, capped at `windowMs`. */
  ageMs: number;
  /** Total length (ms) of the finished tick intervals that lie wholly inside the window; never above `windowMs`. */
  observedMs: number;
  /** True while the monitor has run for less than `windowMs`. */
  warmingUp: boolean;
  /**
   * Longest finished tick interval (ms) that ENDED inside the window, at its full length (it may be longer than the
   * window); `null` when none ended inside it. A block still in progress has no end yet and is not counted.
   */
  maxGapMs: number | null;
  /** Event-loop utilization (0..1) over the wholly-observed intervals; `null` when there are none. */
  utilization: number | null;
}

export interface EventLoopSnapshot {
  /** Mean event-loop delay in ms (histogram mean, ns→ms). */
  lagMeanMs: number;
  /** p99 event-loop delay in ms (ns→ms). */
  lagP99Ms: number;
  /** Event-loop utilization ratio (0..1) over the monitor's lifetime. */
  utilization: number;
  /** Whole ms since the last recorded tick (grows while the loop stalls). */
  lastTickAgeMs: number;
  /** Verdict from {@link evaluateEventLoopHealthy}. */
  healthy: boolean;
  /** The last few minutes, read without resetting or consuming anything. */
  recent: EventLoopRecent;
}

export interface EventLoopMonitorOptions {
  /** Clock for the last-tick age. Defaults to the monotonic clock: a wall-clock step must not read as a stall. */
  now?: () => number;
  /** Histogram resolution (ms). Defaults to {@link EVENT_LOOP_DELAY_RESOLUTION_MS}. */
  resolutionMs?: number;
  /** lastTick refresh interval (ms). Defaults to {@link EVENT_LOOP_TICK_INTERVAL_MS}. */
  tickIntervalMs?: number;
  /**
   * Start the histogram + tick interval immediately. Default true. Tests pass
   * false to drive `recordTick()` + an injected clock deterministically.
   */
  autoStart?: boolean;
  /** Optional diagnostic observation on the existing tick; never a new timer. */
  onTick?: (at: number, previous: number) => void;
  monotonicNow?: () => number;
  /** Cumulative event-loop utilization reading (ms of active and idle time). Defaults to `performance.eventLoopUtilization()`. */
  eventLoopUtilization?: () => { active: number; idle: number };
}

const NS_PER_MS = 1_000_000;

export class EventLoopMonitor {
  private readonly histogram: ReturnType<typeof monitorEventLoopDelay>;
  private readonly now: () => number;
  private readonly tickIntervalMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastTickAt: number;
  private eluBaseline: EventLoopUtilization;
  private started = false;
  private monotonicTick: number;
  private readonly monotonicNow: () => number;
  private readonly onTick?: (at: number, previous: number) => void;
  private readonly readElu: () => { active: number; idle: number };
  // Recent window: one interval per tick, (end, length, active, idle) in a ring allocated once.
  private readonly ring: Float64Array;
  private readonly ringCapacity: number;
  private ringHead = 0;
  private ringCount = 0;
  private startedAtMono: number | null = null;
  private lastElu: { active: number; idle: number };

  constructor(opts: EventLoopMonitorOptions = {}) {
    this.now = opts.now ?? (() => performance.now());
    this.monotonicNow = opts.monotonicNow ?? (() => performance.now());
    this.monotonicTick = this.monotonicNow();
    this.onTick = opts.onTick;
    this.tickIntervalMs = opts.tickIntervalMs ?? EVENT_LOOP_TICK_INTERVAL_MS;
    this.readElu = opts.eventLoopUtilization ?? (() => performance.eventLoopUtilization());
    this.ringCapacity = Math.min(
      RECENT_RING_MAX_INTERVALS,
      Math.ceil(EVENT_LOOP_RECENT_WINDOW_MS / Math.max(1, this.tickIntervalMs)) + 2,
    );
    this.ring = new Float64Array(this.ringCapacity * 4);
    this.lastElu = this.readElu();
    this.histogram = monitorEventLoopDelay({
      resolution: opts.resolutionMs ?? EVENT_LOOP_DELAY_RESOLUTION_MS,
    });
    this.lastTickAt = this.now();
    this.eluBaseline = performance.eventLoopUtilization();
    if (opts.autoStart !== false) this.start();
  }

  /** Enable the histogram and start the tick interval (unref'd — never holds the process open). */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.histogram.enable();
    this.eluBaseline = performance.eventLoopUtilization();
    this.lastTickAt = this.now();
    this.monotonicTick = this.monotonicNow();
    // A (re)start begins a new window: no interval from before it is carried over.
    this.ringHead = 0;
    this.ringCount = 0;
    this.startedAtMono = this.monotonicTick;
    this.lastElu = this.readElu();
    this.timer = setInterval(() => this.recordTick(), this.tickIntervalMs);
    // A monitor tick must never keep the daemon alive on its own.
    this.timer.unref?.();
  }

  /** Refresh the last-tick timestamp. Exposed for deterministic tests. */
  recordTick(): void {
    this.lastTickAt = this.now();
    const previous = this.monotonicTick;
    this.monotonicTick = this.monotonicNow();
    if (this.started) this.recordInterval(previous, this.monotonicTick);
    try { this.onTick?.(this.monotonicTick, previous); } catch { /* Health never depends on diagnostics. */ }
  }

  /** Store the finished interval (start, end] with the event-loop active and idle time spent over it. */
  private recordInterval(start: number, end: number): void {
    const elu = this.readElu();
    const base = this.ringHead * 4;
    this.ring[base] = end;
    this.ring[base + 1] = end - start;
    this.ring[base + 2] = Math.max(0, elu.active - this.lastElu.active);
    this.ring[base + 3] = Math.max(0, elu.idle - this.lastElu.idle);
    this.lastElu = elu;
    this.ringHead = (this.ringHead + 1) % this.ringCapacity;
    if (this.ringCount < this.ringCapacity) this.ringCount++;
  }

  /**
   * The window `(now - W, now]` on the monotonic clock. Gaps count by where they END, at full length; coverage and
   * utilization use only intervals that lie wholly inside the window (nothing is interpolated at the left edge).
   * Reading only computes over the ring: it resets nothing and keeps no per-reader state.
   */
  private recentWindow(): EventLoopRecent {
    const windowMs = EVENT_LOOP_RECENT_WINDOW_MS;
    const now = this.monotonicNow();
    const cutoff = now - windowMs;
    let maxGapMs: number | null = null;
    let observedMs = 0;
    let active = 0;
    let idle = 0;
    for (let n = 0; n < this.ringCount; n++) {
      const base = n * 4;
      const end = this.ring[base]!;
      const gap = this.ring[base + 1]!;
      if (end <= cutoff) continue;
      if (maxGapMs === null || gap > maxGapMs) maxGapMs = gap;
      if (end - gap > cutoff) {
        observedMs += gap;
        active += this.ring[base + 2]!;
        idle += this.ring[base + 3]!;
      }
    }
    const runMs = this.startedAtMono === null ? 0 : Math.max(0, now - this.startedAtMono);
    return {
      windowMs,
      ageMs: Math.min(windowMs, runMs),
      observedMs,
      warmingUp: runMs < windowMs,
      maxGapMs,
      utilization: active + idle > 0 ? active / (active + idle) : null,
    };
  }

  snapshot(): EventLoopSnapshot {
    const lagMeanMs = Number.isFinite(this.histogram.mean) ? this.histogram.mean / NS_PER_MS : 0;
    const lagP99Ms = this.histogram.percentile(99) / NS_PER_MS;
    const elu = performance.eventLoopUtilization(this.eluBaseline);
    const lastTickAgeMs = Math.max(0, Math.floor(this.now() - this.lastTickAt));
    return {
      lagMeanMs,
      lagP99Ms,
      utilization: elu.utilization,
      lastTickAgeMs,
      healthy: evaluateEventLoopHealthy({ lagMeanMs, lastTickAgeMs }),
      recent: this.recentWindow(),
    };
  }

  /** Disable the histogram and clear the tick interval. Idempotent. */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.started) {
      this.histogram.disable();
      this.started = false;
    }
  }
}
