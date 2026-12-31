// A deadline for a call to a network hub or account that a suspended machine can't stretch. A timer (setTimeout) and
// performance.now() count only time the machine is running: a hosted machine that suspends in the middle of a call
// (a cloud machine that sleeps after 30 s idle, a paused VM) resumes with the call still waiting on a connection the far end dropped long
// ago, and a 60-second deadline then needs 60 seconds awake in all. A machine woken for 30 s at a time gathers them
// only across later wakes, and while it waits the call, and the connector's whole round behind it, stays stuck. This
// deadline also reads the wall clock, which the machine's clock sync moves forward on resume: whichever clock has run
// past the limit ends the call, checked every second while the machine runs. A wall clock set back reads as no time
// passed; the running clock still counts. The tradeoff: a large forward correction of the wall clock while the machine
// is awake ends a healthy call early too (and shortens the pass's intake and reporting shares); the next pass tries again.
export interface HubDeadline {
  /** Aborts when the deadline passes on either clock, or when the given signal aborts. */
  readonly signal: AbortSignal;
  /** Time used so far: the larger of the running and wall clocks' readings. */
  elapsedMs(): number;
  /** Whether the deadline has passed (on either clock) or the signal aborted. */
  expired(): boolean;
  /** Stops its timers. Call when the work it bounds is done. */
  end(): void;
}

export function hubDeadline(timeoutMs: number, opts: { signal?: AbortSignal; wallNow?: () => number; checkMs?: number } = {}): HubDeadline {
  const wallNow = opts.wallNow ?? Date.now;
  const runStart = performance.now(), wallStart = wallNow();
  const controller = new AbortController();
  const elapsedMs = () => Math.max(performance.now() - runStart, wallNow() - wallStart);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  // The wall clock's jump on resume is seen at the first check after it, within a second of the machine running again.
  const check = setInterval(() => { if (elapsedMs() >= timeoutMs) controller.abort(); }, Math.max(10, opts.checkMs ?? 1_000));
  timer.unref?.();
  check.unref?.();
  const stop = () => controller.abort();
  if (opts.signal?.aborted) controller.abort();
  opts.signal?.addEventListener("abort", stop, { once: true });
  const end = () => { clearTimeout(timer); clearInterval(check); opts.signal?.removeEventListener("abort", stop); };
  controller.signal.addEventListener("abort", () => { clearTimeout(timer); clearInterval(check); }, { once: true });
  return { signal: controller.signal, elapsedMs, expired: () => controller.signal.aborted || elapsedMs() >= timeoutMs, end };
}
