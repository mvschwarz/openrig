import type { WatchdogJob, WatchdogJobsRepository } from "./watchdog-jobs-repository.js";
import { watchdogSpecProblem, type ReminderPass, type WatchdogPolicyEngine } from "./watchdog-policy-engine.js";
import { nextDueAt } from "./watchdog-due.js";
import { watchdogSpecRepair } from "./watchdog-job-update.js";

/** One turn of the event loop (setImmediate), not a microtask: queued I/O and timers run before the pass goes on. */
export const yieldToLoop = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Watchdog scheduler (PL-004 Phase C; daemon-native supervision tree
 * member). Joins createDaemon's lifecycle: started by startup.ts after
 * the policy engine is ready, stopped during graceful shutdown.
 *
 * Loop semantics:
 *   - Wakes every `tickIntervalMs` (default 1000) and queries the
 *     repository for active jobs whose `interval_seconds` has elapsed
 *     since `last_evaluation_at` (or who have never been evaluated).
 *   - For each due job, calls policyEngine.evaluate(job). The engine
 *     records meaningful outcomes; pure not-due polls are filtered
 *     here and never reach history.
 *   - A paused job (`rig watchdog pause`, #5132) is left out. Each pass first resumes the jobs whose pause has reached its
 *     end time, measuring their schedule from that pass, so a resume never fires at once or replays what was missed.
 *   - SQLite is the canonical schedule state — restart recovery is
 *     automatic: on startup, `listActive()` returns the same set
 *     and `last_evaluation_at` determines next-due.
 *
 * Concurrency:
 *   - One in-flight tick at a time. If a tick takes longer than
 *     tickIntervalMs (long policy.evaluate or slow delivery), the
 *     next tick is delayed; we don't queue overlapping ticks.
 *   - Within a tick, jobs are evaluated sequentially. This bounds
 *     resource use and matches the POC's single-loop behavior.
 *   - Between due jobs a tick takes one event-loop turn (setImmediate).
 *     A test that fakes setImmediate must advance it, or fake only Date.
 *
 * Shutdown:
 *   - stop() sets shuttingDown=true, clears the timer, and awaits the
 *     in-flight tick (if any). Idempotent.
 */

export interface WatchdogSchedulerDeps {
  jobsRepo: WatchdogJobsRepository;
  policyEngine: WatchdogPolicyEngine;
  /** Tick wake-up cadence. Default 1000 ms. */
  tickIntervalMs?: number;
  /** Override clock for tests. */
  now?: () => Date;
  /** Override timer scheduler for tests. */
  setTimer?: (cb: () => void, ms: number) => NodeJS.Timeout;
  clearTimer?: (handle: NodeJS.Timeout) => void;
  /** Reconcile durable domain state before taking the due-job snapshot. */
  beforeTick?: () => void;
  /** A pause whose --until has come, lifted by this pass. */
  onPauseEnded?: (job: WatchdogJob) => void;
  /** Notification on tick errors (for telemetry; defaults to console.error). */
  onTickError?: (err: unknown) => void;
}

export class WatchdogScheduler {
  private readonly jobsRepo: WatchdogJobsRepository;
  private readonly policyEngine: WatchdogPolicyEngine;
  private readonly tickIntervalMs: number;
  private readonly now: () => Date;
  private readonly setTimer: (cb: () => void, ms: number) => NodeJS.Timeout;
  private readonly clearTimer: (handle: NodeJS.Timeout) => void;
  private readonly beforeTick?: () => void;
  private readonly onPauseEnded?: (job: WatchdogJob) => void;
  private readonly onTickError: (err: unknown) => void;

  private timer: NodeJS.Timeout | null = null;
  private inflight: Promise<void> | null = null;
  private shuttingDown = false;
  private started = false;

  constructor(deps: WatchdogSchedulerDeps) {
    this.jobsRepo = deps.jobsRepo;
    this.beforeTick = deps.beforeTick;
    this.onPauseEnded = deps.onPauseEnded;
    this.policyEngine = deps.policyEngine;
    this.tickIntervalMs = deps.tickIntervalMs ?? 1000;
    this.now = deps.now ?? (() => new Date());
    this.setTimer = deps.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
    this.clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle));
    this.onTickError = deps.onTickError ?? ((err) => console.error("[watchdog] tick error", err));
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.shuttingDown = false;
    this.scheduleNextTick();
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.shuttingDown = true;
    if (this.timer) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
    if (this.inflight) {
      try {
        await this.inflight;
      } catch {
        // Errors already logged via onTickError; suppress during shutdown.
      }
    }
    this.started = false;
  }

  isRunning(): boolean {
    return this.started && !this.shuttingDown;
  }

  /**
   * Run one tick synchronously (await result). Exposed for tests so
   * they can drive ticks without timers. Production path calls this
   * via the timer loop.
   */
  async runTickNow(): Promise<void> {
    if (this.inflight) {
      await this.inflight;
      return;
    }
    this.inflight = this.tick();
    try {
      await this.inflight;
    } finally {
      this.inflight = null;
    }
  }

  private scheduleNextTick(): void {
    if (this.shuttingDown) return;
    this.timer = this.setTimer(() => {
      void this.runTickNow()
        .catch((err) => this.onTickError(err))
        .finally(() => this.scheduleNextTick());
    }, this.tickIntervalMs);
  }

  private async tick(): Promise<void> {
    if (this.shuttingDown) return;
    const passStartedAt = this.now();
    const nowMs = passStartedAt.getTime();
    this.beforeTick?.();
    let resumed: WatchdogJob[] = [];
    try { resumed = this.jobsRepo.resumeDuePauses(passStartedAt); } catch (err) { this.onTickError(err); }
    for (const job of resumed) {
      try { this.onPauseEnded?.(job); } catch (err) { this.onTickError(err); }
    }
    const active = this.jobsRepo.listActive();
    // Parked-row reminders due in this pass are held and sent at its end, one message per seat.
    const pass: ReminderPass = { held: [] };
    let evaluated = false;
    for (const job of active) {
      if (this.shuttingDown) return;
      if (job.pausedAt !== null) continue;
      if (!isDue(job, nowMs)) continue;
      // Everything done for one job is inside its own error boundary, so a failure is that job's and the pass goes on.
      try {
        // A job whose unchanged stored spec is already known to be unusable would fail the same way again: the pass leaves
        // it out (still counted, and still shown in list and status) until its spec changes. One whose spec doesn't parse
        // costs a map lookup. One whose policy refused its spec first gets its owning domain's check, which reads that
        // domain and may retire it, so it takes its turn below like an evaluation (invalidSpecPassOver).
        const passOver = this.policyEngine.invalidSpecPassOver(job);
        if (passOver === "skip") { this.policyEngine.passOverInvalidSpec(job); continue; }
        // Let the event loop take a turn between jobs (the #2649 pattern): an evaluate that does its work without real I/O
        // resolves at once, and awaiting it only runs microtasks, so without this one pass over every due job held the
        // loop, and no request was answered until it ended. A job stopped or ended meanwhile is left alone; order is unchanged.
        if (evaluated) {
          await yieldToLoop();
          if (this.shuttingDown) return;
          const current = this.jobsRepo.getById(job.jobId);
          // A job paused and resumed meanwhile has a new schedule boundary: it isn't due until that boundary says so.
          if (current?.state !== "active" || current.pausedAt !== null || !isDue(current, nowMs)) continue;
        }
        evaluated = true;
        if (passOver === "check") { this.policyEngine.passOverInvalidSpec(job); continue; }
        await this.policyEngine.evaluate(job, passStartedAt.toISOString(), pass);
      } catch (err) {
        // A stored spec the daemon can't read or use would fail the same way on every pass. It's reported once for that
        // spec and shown in `rig watchdog list` and `status`, later passes leave the job out until its spec changes, and
        // the other jobs keep running. Any other error is logged and retried on each pass.
        const noted = this.policyEngine.noteInvalidSpec(job, err);
        if (noted !== "known") this.onTickError(noted === "new" ? invalidSpecReport(job, err) : err);
      }
    }
    if (this.shuttingDown) return;
    await this.policyEngine.deliverHeldReminders(pass, (err) => this.onTickError(err), () => this.shuttingDown);
  }
}

/** The one report for a job whose stored spec can't be used: what's wrong, that it won't repeat, and the repair that
 *  job supports. */
function invalidSpecReport(job: WatchdogJob, err: unknown): Error {
  const problem = watchdogSpecProblem(err)!;
  return Object.assign(new Error(
    `watchdog job ${job.jobId} (${job.policy}) can't be used: ${problem.code}${problem.field ? ` (${problem.field})` : ""}: ` +
    `${problem.message}. This is reported once for this spec, and rig watchdog list and status show it; the other jobs ` +
    `keep running. ${watchdogSpecRepair(job)}.`,
    { cause: err },
  ), { code: problem.code, jobId: job.jobId });
}

/**
 * R1 fix: scan cadence is governed by `scan_interval_seconds` when
 * supplied, falling back to `interval_seconds`. Mirrors POC engine
 * (lib/engine.mjs:38-46) where `last_scan_at` and `scan_interval_seconds`
 * gate the policy invocation. Wake-cadence (`active_wake_interval_seconds`)
 * is enforced one layer up by the policy engine, NOT here.
 */
export function isDue(job: WatchdogJob, nowMs: number): boolean {
  const due = nextDueAt(job);
  return due === null || nowMs >= due;
}
