/**
 * #4903: the connector's report of an exec run to its own daemon, for the run's event stream. It reports what the
 * connector already does and acts on nothing: events are numbered per run from 1 (the connector is the single writer
 * under the run's claim, so a missing number is a real gap), sent in batches once the run holds its row, retried while
 * the daemon is away, and bounded: what it has to drop is reported as lost, never skipped silently.
 */

export type RunEventType = "run.state" | "session.bound" | "prompt.started" | "session.update" | "permission.requested" | "permission.answered" | "run.outcome";

/** The issue's run.outcome values. */
export type RunOutcomeValue = "completed" | "stopped" | "cancelled" | "failed" | "unknown";

/** A run's terminal event as the issue's table has it, from the connector's outcome: `missing` (the session to load
 *  doesn't exist) is a failure with its own code, and every failure says why in `error`. */
export function runOutcome(ended: { kind: string; summary?: string; stopReason?: string; error?: { code: string; message: string }; usage?: unknown }): Record<string, unknown> {
  const known: RunOutcomeValue[] = ["completed", "stopped", "cancelled", "failed", "unknown"];
  const outcome: RunOutcomeValue = ended.kind === "missing" ? "failed" : known.includes(ended.kind as RunOutcomeValue) ? ended.kind as RunOutcomeValue : "unknown";
  // The agent's own JSON-RPC error passes as it is; anything else is a fixed message, since a summary can hold local
  // text (paths, session ids, the connector's own messages).
  const error = outcome !== "failed" ? undefined
    : ended.error ?? (ended.kind === "missing" ? { code: "session_missing", message: "the session to load doesn't exist for this agent" }
      : { code: "run_failed", message: "the run failed" });
  return { outcome, ...(ended.stopReason ? { stopReason: ended.stopReason } : {}), ...(error ? { error } : {}), ...(ended.usage && Object.keys(ended.usage).length > 0 ? { usage: ended.usage } : {}) };
}

/** One event's data at most, as the daemon keeps it; a larger one is cut, marked `truncated`. */
export const RUN_EVENT_MAX_BYTES = 64 * 1024;

/** How many levels of objects and arrays one event's data can have, as the daemon keeps it; what's nested deeper is cut.
 *  Far more than a real update has, and well below where JSON.stringify, structuredClone or SQLite's JSON functions fail. */
export const RUN_EVENT_MAX_DEPTH = 200;

export interface RunEvent { seq: number; type: RunEventType; at: string; data: Record<string, unknown>; truncated?: true }
export interface RunEventBatch { qitemId: string; claimedAt: string | null; events: RunEvent[]; lost?: Array<{ fromSeq: number; toSeq: number }> }
/** What sending a batch came to: taken; not taken but worth trying again; or refused for good (the run's row was claimed
 *  again or erased), after which nothing more is sent. */
export type RunEventSendResult = "ok" | "retry" | "stop";

/** Where the connector reports. `ready` once the run holds its row, with the claim's time (the row's `claimedAt`), which
 *  every batch names: the daemon accepts a run's events only while that claim stands. Nothing is sent before, so a run that
 *  never held its row reports nothing. `close` sends what's left, waiting a bounded time. */
export interface RunEventSink {
  /** `at` defaults to now; a caller reporting an earlier moment (the run's request) gives its time. */
  emit(type: RunEventType, data: Record<string, unknown>, at?: string): void;
  ready(claimedAt: string | null): void;
  close(): Promise<void>;
}

export interface RunEventReporterOptions {
  qitemId: string;
  /** Events kept while the daemon is away; past it the oldest are dropped and reported lost. */
  maxBuffered?: number;
  /** Events per batch. */
  batchMax?: number;
  /** The wait before trying a batch the daemon didn't take again. */
  retryMs?: number;
  /** How long `close` waits for what's left to be taken. */
  closeWaitMs?: number;
}

/** Cuts `data` to `RUN_EVENT_MAX_DEPTH` levels, with `…` for what's below, and to `max` bytes of JSON by shortening its
 *  longest strings, keeping its shape; `{}` when that can't do it. */
export function cutToSize(data: Record<string, unknown>, max = RUN_EVENT_MAX_BYTES): { data: Record<string, unknown>; truncated: boolean } {
  // Most events are small: an upper bound on their JSON size, from string lengths alone, skips serializing them.
  if (jsonBytesAtMost(data) <= max) return { data, truncated: false };
  // The depth comes first: nothing below may walk or serialize a value nested without a limit.
  if (!deeperThan(data, RUN_EVENT_MAX_DEPTH) && Buffer.byteLength(JSON.stringify(data)) <= max) return { data, truncated: false };
  const copy = atMostDeep(data, RUN_EVENT_MAX_DEPTH) as Record<string, unknown>;
  for (let pass = 0; pass < 64; pass++) {
    const size = Buffer.byteLength(JSON.stringify(copy));
    if (size <= max) return { data: copy, truncated: true };
    // The longest string anywhere in it, and where it is.
    let longest: { holder: Record<string, unknown> | unknown[]; key: string | number; length: number } | null = null;
    const visit = (value: unknown) => {
      if (Array.isArray(value)) value.forEach((item, i) => (typeof item === "string" ? consider(value, i, item) : visit(item)));
      else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) typeof item === "string" ? consider(value as Record<string, unknown>, key, item) : visit(item);
    };
    const consider = (holder: Record<string, unknown> | unknown[], key: string | number, text: string) => {
      if (!longest || text.length > longest.length) longest = { holder, key, length: text.length };
    };
    visit(copy);
    const found = longest as { holder: Record<string, unknown> | unknown[]; key: string | number; length: number } | null;
    if (!found || found.length <= 64) break;
    const over = size - max;
    const keep = Math.max(0, Math.min(found.length - over - 64, Math.floor(found.length / 2)));
    const text = (found.holder as Record<string | number, string>)[found.key]!;
    (found.holder as Record<string | number, unknown>)[found.key] = `${text.slice(0, keep)}…`;
  }
  return Buffer.byteLength(JSON.stringify(copy)) <= max ? { data: copy, truncated: true } : { data: {}, truncated: true };
}

/** Whether `value` has more than `levels` levels of objects and arrays. */
function deeperThan(value: unknown, levels: number): boolean {
  return typeof value === "object" && value !== null && (levels === 0 || Object.values(value).some((item) => deeperThan(item, levels - 1)));
}

/** A copy of `value` with `levels` levels of objects and arrays at most, and `…` in place of what's nested deeper. */
function atMostDeep(value: unknown, levels: number): unknown {
  if (typeof value !== "object" || value === null) return value;
  if (levels === 0) return "…";
  if (Array.isArray(value)) return value.map((item) => atMostDeep(item, levels - 1));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, atMostDeep(item, levels - 1)]));
}

/** An upper bound on `value`'s JSON size in bytes, without serializing it: a UTF-16 unit is at most 6 bytes escaped. */
function jsonBytesAtMost(value: unknown, depth = 0): number {
  if (depth > 64) return Infinity;
  if (typeof value === "string") return value.length * 6 + 2;
  if (value === null || typeof value !== "object") return 32;
  let total = 2;
  for (const [key, item] of Array.isArray(value) ? value.entries() : Object.entries(value)) {
    total += (typeof key === "string" ? key.length * 6 + 3 : 0) + jsonBytesAtMost(item, depth + 1) + 1;
    if (total > RUN_EVENT_MAX_BYTES) return total;
  }
  return total;
}

/** `ranges` without the numbers in `taken`: each range kept, cut or split around them. */
function withoutNumbers(ranges: Array<{ fromSeq: number; toSeq: number }>, taken: Array<{ fromSeq: number; toSeq: number }>): Array<{ fromSeq: number; toSeq: number }> {
  let left = ranges.map((range) => ({ ...range }));
  for (const cut of taken) {
    left = left.flatMap((range) => {
      if (cut.toSeq < range.fromSeq || cut.fromSeq > range.toSeq) return [range];
      return [
        ...(range.fromSeq < cut.fromSeq ? [{ fromSeq: range.fromSeq, toSeq: cut.fromSeq - 1 }] : []),
        ...(cut.toSeq < range.toSeq ? [{ fromSeq: cut.toSeq + 1, toSeq: range.toSeq }] : []),
      ];
    });
  }
  return left;
}

export class RunEventReporter implements RunEventSink {
  private seq = 0;
  private buffer: RunEvent[] = [];
  private lost: Array<{ fromSeq: number; toSeq: number }> = [];
  private claim: { claimedAt: string | null } | null = null;
  private stopped = false;
  /** Once the daemon refuses the run: the first number it didn't take. What follows is reported lost at close. */
  private refusedFrom: number | null = null;
  private sending: Promise<void> | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private readonly maxBuffered: number;
  private readonly batchMax: number;
  private readonly retryMs: number;
  private readonly closeWaitMs: number;

  constructor(private readonly send: (batch: RunEventBatch) => Promise<RunEventSendResult>, private readonly options: RunEventReporterOptions) {
    this.maxBuffered = options.maxBuffered ?? 1_000;
    this.batchMax = options.batchMax ?? 100;
    this.retryMs = options.retryMs ?? 2_000;
    this.closeWaitMs = options.closeWaitMs ?? 5_000;
  }

  /** Never throws: it's called where the run reads its agent and where it ends, and a report must not change either. */
  emit(type: RunEventType, data: Record<string, unknown>, at?: string): void {
    const seq = ++this.seq;
    if (this.stopped) return;
    let cut: ReturnType<typeof cutToSize>;
    try { cut = cutToSize(data); } catch { cut = { data: {}, truncated: true }; }
    this.buffer.push({ seq, type, at: at ?? new Date().toISOString(), data: cut.data, ...(cut.truncated ? { truncated: true as const } : {}) });
    while (this.buffer.length > this.maxBuffered) {
      const dropped = this.buffer.shift()!;
      const last = this.lost.at(-1);
      if (last && last.toSeq === dropped.seq - 1) last.toSeq = dropped.seq;
      else this.lost.push({ fromSeq: dropped.seq, toSeq: dropped.seq });
    }
    this.kick();
  }

  ready(claimedAt: string | null): void {
    this.claim = { claimedAt };
    this.kick();
  }

  /** Sends what's waiting, a batch at a time, unless a send or a retry is already under way. */
  private kick(): void {
    if (!this.claim || this.stopped || this.sending || this.retry) return;
    if (this.buffer.length === 0 && this.lost.length === 0) return;
    // The next batch starts once this one is settled, so an event that arrived meanwhile goes out without waiting for
    // another.
    this.sending = this.sendBatch(this.claim).finally(() => { this.sending = null; this.kick(); });
  }

  private async sendBatch(claim: { claimedAt: string | null }): Promise<void> {
    const events = this.buffer.slice(0, this.batchMax);
    const lost = this.lost.map((range) => ({ ...range })); // a copy: an overflow meanwhile extends this.lost, not what's sent
    let result: RunEventSendResult;
    try {
      result = await this.send({ qitemId: this.options.qitemId, ...claim, events, ...(lost.length ? { lost } : {}) });
    } catch {
      result = "retry";
    }
    if (result === "stop") {
      this.refusedFrom = Math.min(events[0]?.seq ?? Infinity, lost[0]?.fromSeq ?? Infinity, this.seq);
      this.stopped = true; this.buffer = []; this.lost = [];
      return;
    }
    if (result === "retry") {
      this.retry = setTimeout(() => { this.retry = null; this.kick(); }, this.retryMs);
      this.retry.unref?.();
      return;
    }
    // Taken: drop exactly what was sent (more may have arrived, or been dropped, meanwhile). An event dropped from the
    // buffer while it was being sent was taken, so it's no longer lost either.
    const sent = new Set(events.map((e) => e.seq));
    this.buffer = this.buffer.filter((e) => !sent.has(e.seq));
    this.lost = withoutNumbers(this.lost, [...lost, ...events.map((e) => ({ fromSeq: e.seq, toSeq: e.seq }))]);
  }

  /** Sends what's left, waiting at most `closeWaitMs`; then stops. A run never hangs on its report. */
  async close(): Promise<void> {
    const claim = this.claim;
    if (!claim) { this.stopped = true; return; }
    const deadline = Date.now() + this.closeWaitMs;
    while (!this.stopped && (this.buffer.length > 0 || this.lost.length > 0 || this.sending) && Date.now() < deadline) {
      if (this.retry) { clearTimeout(this.retry); this.retry = null; }
      this.kick();
      const pending = this.sending ?? Promise.resolve();
      await Promise.race([pending, new Promise((resolve) => setTimeout(resolve, Math.min(this.retryMs, Math.max(1, deadline - Date.now()))))]);
    }
    if (this.retry) { clearTimeout(this.retry); this.retry = null; }
    // Refused: what it couldn't deliver ends as a reported gap, never silence. The daemon records what the run's own
    // seat sends it after a refusal as not received.
    if (this.refusedFrom !== null && this.seq >= this.refusedFrom) {
      const left = Math.max(1, deadline - Date.now());
      await Promise.race([this.send({ qitemId: this.options.qitemId, ...claim, events: [], lost: [{ fromSeq: this.refusedFrom, toSeq: this.seq }] }).catch(() => "retry"),
        new Promise((resolve) => setTimeout(resolve, left))]);
      this.refusedFrom = null;
    }
    this.stopped = true;
  }
}
