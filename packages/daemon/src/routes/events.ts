import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { EventBus } from "../domain/event-bus.js";
import type { PersistedEvent } from "../domain/types.js";

export const eventsRoute = new Hono();

/** A replay is read and written this many events at a time, never built whole. */
const REPLAY_PAGE = 500;

/** Event types this stream doesn't carry, live or replayed: high-volume transport diagnostics and historical private
 *  conversation wakeups. Current conversation notifications are transient and never enter this stream. */
const OMITTED_TYPES: readonly string[] = ["transport.delivery_evidence", "transport.prompt_observation", "queue.answer_conversation_stopped"];

function getEventBus(c: { get: (key: string) => unknown }): EventBus {
  return c.get("eventBus" as never) as EventBus;
}

/**
 * `?types=a,b.` keeps only those event types: an exact type, or a prefix ending in "." (queue.). The Studio host's one upstream for Live,
 * Work and Needs you asks only for what they draw, so the daemon never serializes the rest for it. Absent or empty: every type, as before.
 * At most 32 entries, each a short type name; anything else is ignored rather than refused.
 */
export function typesFilter(raw: string | undefined): ((type: string) => boolean) | null {
  if (!raw) return null;
  const parts = raw.split(",").map((t) => t.trim()).filter((t) => /^[a-z][a-z0-9_.-]{0,63}$/.test(t)).slice(0, 32);
  if (!parts.length) return null;
  const exact = new Set(parts.filter((t) => !t.endsWith("."))), prefixes = parts.filter((t) => t.endsWith("."));
  return (type) => exact.has(type) || prefixes.some((p) => type.startsWith(p));
}

eventsRoute.get("/", (c) => {
  const rigId = c.req.query("rigId"); // Optional — omit for global stream
  const wanted = typesFilter(c.req.query("types"));
  // `?replay=<n>` asks for the newest n events (0: none); `all`, no `replay` or any other value, the whole log, as before
  // the parameter existed.
  const replay = c.req.query("replay");
  const replayCount = replay !== undefined && /^\d+$/.test(replay) ? Number(replay) : null;

  // EventSource sends Last-Event-ID when it reconnects: the events after it are replayed, whatever `replay` says.
  const lastEventIdRaw = c.req.header("Last-Event-ID");
  const lastEventId = lastEventIdRaw === undefined ? null : parseInt(lastEventIdRaw, 10);

  const eventBus = getEventBus(c);

  return streamSSE(c, async (stream) => {
    // Buffer for live events arriving during replay
    const buffer: PersistedEvent[] = [];
    let replaying = true;
    let maxReplayedSeq = 0;

    // 1. Subscribe to live bus BEFORE replay query (no gap)
    const unsubscribe = eventBus.subscribe((event) => {
      // A transient event (view.changed) is never stored, so it is never replayed and its seq is its cause's: this
      // stream carries stored events only, live and replayed alike.
      if (event.transient) return;
      if (OMITTED_TYPES.includes(event.type)) return;
      if (wanted && !wanted(event.type)) return;
      // Rig-scoped: filter by rigId. Global: accept all events.
      if (rigId) {
        const eventRigId = "rigId" in event ? (event as { rigId: string }).rigId : null;
        if (eventRigId !== rigId) return;
      }
      if (replaying) {
        buffer.push(event);
      } else {
        // Stream directly — skip if already sent during replay
        if (event.seq <= maxReplayedSeq) return;
        stream.writeSSE({ id: String(event.seq), data: JSON.stringify(event) }).catch(() => {});
      }
    });

    const aborted = new Promise<void>((resolve) => {
      stream.onAbort(() => resolve());
    });

    try {
      // Where the replay starts, read once subscribed: an event stored after it is either replayed or buffered. Without
      // Last-Event-ID, `?replay=<n>` replays the newest n (0: from now on), the whole log when it holds no more.
      // Where it ends, read once subscribed too: an event stored after it is buffered, so events arriving while the
      // pages are written can neither keep the replay going nor be sent twice.
      const upTo = eventBus.maxSeq();
      // A client can reconnect to an older database after a backup is restored. Its old cursor then points past the
      // log, so keeping it would discard every live event until the new log catches up. Treat that cursor as a fresh
      // connection and honor its replay preference; replays may repeat events from the old database generation.
      const lastSeq = lastEventId !== null && (isNaN(lastEventId) || lastEventId <= upTo) ? (isNaN(lastEventId) ? 0 : lastEventId)
        : replayCount === null ? 0
        : eventBus.seqBeforeNewest(replayCount, rigId, OMITTED_TYPES);
      maxReplayedSeq = lastSeq;

      // 2. Replay missed events from DB, a page at a time
      for (let page = eventBus.replayPage(lastSeq, upTo, REPLAY_PAGE, rigId, OMITTED_TYPES); page.length > 0 && !stream.aborted;
        page = eventBus.replayPage(maxReplayedSeq, upTo, REPLAY_PAGE, rigId, OMITTED_TYPES)) {
        for (const event of page) {
          if (event.seq > maxReplayedSeq) maxReplayedSeq = event.seq;
          if (wanted && !wanted(event.type)) continue;   // skipped, never serialized; the cursor still moves past it
          await stream.writeSSE({ id: String(event.seq), data: JSON.stringify(event) });
        }
      }

      // 3. Drain buffer while still in replaying mode (new live events
      //    continue to buffer, preserving monotonic ordering)
      //    Drain in a loop since new events may arrive during drain.
      while (buffer.length > 0) {
        const snapshot = buffer.splice(0);
        for (const event of snapshot) {
          if (event.seq <= maxReplayedSeq) continue; // dedup
          await stream.writeSSE({ id: String(event.seq), data: JSON.stringify(event) });
          if (event.seq > maxReplayedSeq) maxReplayedSeq = event.seq;
        }
      }

      // 4. Switch to live mode — new events go directly to stream
      replaying = false;

      // 4. Keep stream alive until client disconnects
      await aborted;
    } finally {
      unsubscribe();
    }
  });
});

/** The first seq at or after a time (EventBus.seqAtOrAfter). Exported for its test. */
export const seqAtOrAfter = (bus: EventBus, atMs: number): number => bus.seqAtOrAfter(atMs);

/** Most events one page answers; a page reads at most PAGE_SCAN stored events to fill it, so a narrow filter can't read the whole log. */
export const PAGE_MAX = 500, PAGE_SCAN = 5_000;

/**
 * GET /api/events/page: a bounded page of stored events, as JSON, for Live's catch-up (from where a viewer left off) and replay (a past
 * range). `after=<seq>` or `since=<ISO time>` starts it; `until=<ISO time>` ends it; `limit` (default and most PAGE_MAX); `types` as the
 * stream. Answers { events, next, upTo, more, floor, pruned }: pass `next` as `after` for the following page; `pruned` says the range began below the
 * events retention floor, so some of it is gone. Read only when a page asks; never live.
 */
eventsRoute.get("/page", (c) => {
  const bus = getEventBus(c), wanted = typesFilter(c.req.query("types"));
  const lim = Number.parseInt(c.req.query("limit") ?? "", 10), limit = Number.isInteger(lim) && lim > 0 ? Math.min(lim, PAGE_MAX) : PAGE_MAX;
  const afterRaw = c.req.query("after"), sinceMs = Date.parse(c.req.query("since") ?? ""), untilMs = Date.parse(c.req.query("until") ?? "");
  const after = afterRaw !== undefined && /^\d+$/.test(afterRaw) ? Number(afterRaw) : Number.isFinite(sinceMs) ? seqAtOrAfter(bus, sinceMs) - 1 : bus.maxSeq();
  const upTo = Number.isFinite(untilMs) ? seqAtOrAfter(bus, untilMs) - 1 : bus.maxSeq();
  const events: PersistedEvent[] = [];
  let cursor = Math.max(0, after), scanned = 0;
  while (events.length < limit && cursor < upTo && scanned < PAGE_SCAN) {
    const page = bus.replayPage(cursor, upTo, Math.min(REPLAY_PAGE, PAGE_SCAN - scanned), undefined, OMITTED_TYPES);
    if (!page.length) { cursor = upTo; break; }
    for (const e of page) {
      scanned++; cursor = e.seq;
      if (wanted && !wanted(e.type)) continue;
      events.push(e);
      if (events.length >= limit) break;
    }
  }
  // The retention floor: events at or below it may have been pruned, so a page starting there doesn't hold the whole range it was asked for
  // (pruned): Live then says its history isn't complete instead of reading less work as the truth.
  const floor = bus.retentionFloor();
  return c.json({ events, next: cursor, upTo, more: cursor < upTo, floor, pruned: floor > 0 && after < floor });
});
