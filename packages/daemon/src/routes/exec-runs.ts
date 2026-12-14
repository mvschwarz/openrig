import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import { ExecRunRefusal, type ExecRunEvent, type ExecRunEvents, type ExecRunGap, type ExecRunItem } from "../domain/exec-run-events.js";
import { requireSenderIdentity } from "./require-sender-identity.js";

/**
 * #4903: an exec run's events. `POST /runs/<runId>/events` is the connector's report (internal, on the same terms as its
 * queue writes: the sender header names the seat, which must hold the run's row); `GET /runs/<runId>/events` is the run's
 * stream for local callers, on the same terms as the queue's reads.
 */
export function execRunRoutes(deps: { events?: ExecRunEvents }): Hono {
  const app = new Hono();

  app.post("/runs/:runId/events", async (c) => {
    if (!deps.events) return unavailable(c);
    const identity = requireSenderIdentity(c, { verb: "exec run events" });
    if (!identity.ok) return identity.response;
    const body = await c.req.json().catch(() => null);
    try {
      return c.json({ ok: true, ...deps.events.ingest(c.req.param("runId"), identity.session, body) });
    } catch (error) {
      if (error instanceof ExecRunRefusal) return c.json({ ok: false, code: error.code, message: error.message }, error.status);
      throw error;
    }
  });

  app.get("/runs/:runId/events", (c) => streamRunEvents(c, deps.events, c.req.param("runId")));
  return app;
}

function unavailable(c: Context) {
  return c.json({ ok: false, code: "exec_run_events_unavailable", message: "This daemon doesn't keep exec run events." }, 503);
}

/** Where an item ends in the run's sequence: an event's number, a gap's last. */
const itemEnd = (item: ExecRunItem) => (item.kind === "event" ? item.event.seq : item.gap.toSeq);

/** An event as the issue's table has it: named for its type, `id:` its number, its data flat with the run's id and its
 *  time (and `run.state`'s row), `truncated: true` only when cut. */
const eventFrame = (event: ExecRunEvent) => ({
  event: event.type, id: String(event.seq),
  // The run's own fields are set after the event's data, so data can never name another run, row or time.
  data: JSON.stringify(Object.assign({ runId: event.runId }, event.data, { runId: event.runId,
    ...(event.type === "run.state" ? { qitemId: event.qitemId } : {}), at: event.at, ...(event.truncated ? { truncated: true } : {}) })),
});

/**
 * One run's events as SSE (frames above); a gap is `event: gap` with `{runId, fromSeq, toSeq, reason}`, in place, with no
 * id. What's kept is replayed by default (`?replay=all`), then live events; `Last-Event-ID` resumes after it, and
 * `?replay=none` sends only what arrives from now on. Live events are subscribed before the replay is read, and sent once.
 * An erased run's stream says so (`gap`, `erased`) and closes. A run never seen is 404 with no content.
 */
export function streamRunEvents(c: Context, events: ExecRunEvents | undefined, runId: string,
  opts: { allowed?: () => boolean; recheckMs?: number } = {}) {
  if (!events) return unavailable(c);
  const run = events.run(runId);
  if (!run) return c.body(null, 404);
  const replayAll = c.req.query("replay") !== "none";
  const lastRaw = c.req.header("Last-Event-ID");
  const last = lastRaw !== undefined && /^\d+$/.test(lastRaw.trim()) ? Number(lastRaw.trim()) : null;

  return streamSSE(c, async (stream) => {
    // A caller with a credential (the app route) is checked again before each item and every `recheckMs`: once it no
    // longer may read the run, the stream ends.
    let refused = false;
    const allowed = () => { if (!refused && opts.allowed && !opts.allowed()) refused = true; return !refused; };
    // The run's terminal event: once it's written, replayed or live, the stream ends.
    let ended = false;
    const write = async (item: ExecRunItem) => {
      if (ended) return;
      if (!allowed()) { finish(); return; }
      await (item.kind === "event"
        ? stream.writeSSE(eventFrame(item.event))
        : stream.writeSSE({ event: "gap", data: JSON.stringify(item.gap) }));
      if (item.kind === "event" && item.event.type === "run.outcome") { ended = true; finish(); }
    };
    const erasedGap = (gap: ExecRunGap) => stream.writeSSE({ event: "gap", data: JSON.stringify(gap) });
    if (run.erasedAt) {
      await erasedGap({ runId, fromSeq: 1, toSeq: Math.max(1, run.lastSeq), reason: "erased" });
      return;
    }

    let finish = () => {};
    const done = new Promise<void>((resolve) => { finish = resolve; stream.onAbort(() => resolve()); });
    const recheck = opts.allowed ? setInterval(() => { if (!allowed()) finish(); }, opts.recheckMs ?? 15_000) : null;
    const buffer: ExecRunItem[] = [];
    let replaying = true;
    let sentUpTo = 0;
    let erased: ExecRunGap | null = null;
    // Live items are sent once each, after anything already sent; a gap reaching back over what was sent is cut to start
    // after it.
    const sendLive = (item: ExecRunItem) => {
      if (itemEnd(item) <= sentUpTo) return Promise.resolve();
      const shown: ExecRunItem = item.kind === "gap" ? { kind: "gap", gap: { ...item.gap, fromSeq: Math.max(item.gap.fromSeq, sentUpTo + 1) } } : item;
      sentUpTo = itemEnd(item);
      return write(shown);
    };
    const unsubscribe = events.subscribe(runId, (item) => {
      if (replaying) buffer.push(item);
      else sendLive(item).catch(() => {});
    }, (gap) => {
      erased = gap;
      if (!replaying) erasedGap(gap).catch(() => {}).finally(finish);
      else finish();
    });
    try {
      const now = events.run(runId);
      sentUpTo = last ?? (replayAll ? 0 : (now?.lastSeq ?? run.lastSeq));
      // A run whose outcome is already at or before where this stream starts has nothing more to send.
      const outcome = events.outcomeSeq(runId);
      if (outcome !== null && outcome <= sentUpTo) return;
      for (const item of events.replay(runId, sentUpTo)) {
        if (erased || stream.aborted || refused || ended) break;
        await write(item);
        sentUpTo = Math.max(sentUpTo, itemEnd(item));
      }
      while (buffer.length > 0 && !erased && !ended) {
        for (const item of buffer.splice(0)) await sendLive(item);
      }
      replaying = false;
      if (refused || ended) return;
      if (erased) {
        await erasedGap(erased);
        return;
      }
      await done;
    } finally {
      if (recheck) clearInterval(recheck);
      unsubscribe();
    }
  });
}
