import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import { ExecRunRefusal, type ExecRunEvent, type ExecRunEvents, type ExecRunGap, type ExecRunItem } from "../domain/exec-run-events.js";
import { fromLocalClient, requireSenderIdentity } from "./require-sender-identity.js";

/**
 * #4903: an exec run's events. `POST /runs/<runId>/events` is the connector's report (internal, on the same terms as its
 * queue writes: the sender header names the seat, which must hold the run's row); `GET /runs/<runId>/events` is the run's
 * stream for a client on this machine, checked as the queue's pull routes check theirs. Anything else reads it with an
 * app credential's run-read grant (core-app.ts).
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

  app.get("/runs/:runId/events", (c) => fromLocalClient(c) ? streamRunEvents(c, deps.events, c.req.param("runId"))
    : c.json({ ok: false, code: "exec_run_local_client_required",
      message: "This route takes a client on this machine. Another machine or an app reads a run with an app credential's run-read grant, at /api/apps/v1/runs/<runId>/events." }, 403));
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
 * `?replay=none` sends only what arrives from now on. Each is sent once. An idle stream sends a comment every 15 s.
 * An erased run's stream says so (`gap`, `erased`) and closes. A run never seen is 404 with no content.
 */
export function streamRunEvents(c: Context, events: ExecRunEvents | undefined, runId: string,
  opts: { allowed?: () => boolean; tickMs?: number } = {}) {
  if (!events) return unavailable(c);
  const run = events.run(runId);
  if (!run) return c.body(null, 404);
  // Hono answers a HEAD through this handler and drops the body, so a stream opened for one would never be read or closed.
  if (c.req.method === "HEAD") return c.body(null, 200);
  const replayAll = c.req.query("replay") !== "none";
  const lastRaw = c.req.header("Last-Event-ID");
  const last = lastRaw !== undefined && /^\d+$/.test(lastRaw.trim()) ? Number(lastRaw.trim()) : null;

  return streamSSE(c, async (stream) => {
    const send = (item: ExecRunItem) => stream.writeSSE(item.kind === "event"
      ? eventFrame(events.asKept(item.event)) : { event: "gap", data: JSON.stringify(item.gap) });
    if (run.erasedAt) {
      await send({ kind: "gap", gap: { runId, fromSeq: 1, toSeq: Math.max(1, run.lastSeq), reason: "erased" } });
      return;
    }
    // What's still to go out is read from the store a part at a time: first the replay, then, once that's sent, whatever
    // was stored meanwhile. So a reader that falls behind costs one replay's memory at most, and hears of what the run's
    // bound trimmed before its turn as a gap. Each item goes once the reader has taken the one before, and is checked as
    // it goes, so an erasure or a lost grant covers all that hasn't been handed to the connection.
    let waiting: ExecRunItem[] = [];
    let stored = true;
    let quiet = false;
    let erased: ExecRunGap | null = null;
    let over = false;
    let wake = () => {};
    // At once, even while the reader is stalled on an item.
    const release = () => { waiting = []; clearInterval(timer); unsubscribe(); };
    const stop = () => { over = true; release(); wake(); };
    // A caller with a credential (the app route) is checked again before each item and every `tickMs`: once it no longer
    // may read the run, the stream ends.
    const allowed = () => { if (!over && opts.allowed && !opts.allowed()) stop(); return !over; };
    const timer = setInterval(() => { if (allowed()) { quiet = true; wake(); } }, opts.tickMs ?? 15_000);
    const unsubscribe = events.subscribe(runId, () => { stored = true; wake(); }, (gap) => { erased = gap; release(); wake(); });
    stream.onAbort(stop);
    try {
      let sentUpTo = last ?? (replayAll ? 0 : run.lastSeq);
      // A run whose outcome is already at or before where this stream starts has nothing more to send.
      const outcome = events.outcomeSeq(runId);
      if (outcome !== null && outcome <= sentUpTo) return;
      while (!erased && allowed()) {
        if (waiting.length === 0 && stored) {
          stored = false;
          waiting = events.replay(runId, sentUpTo);
        }
        const item = waiting.shift();
        if (item) {
          sentUpTo = itemEnd(item);
          await send(item);
          // The run's terminal event: once it's sent, replayed or live, the stream ends.
          if (item.kind === "event" && item.event.type === "run.outcome") return;
        } else if (quiet) {
          // An idle stream sends no bytes, and a client or a proxy may end it for that; a comment keeps it open.
          quiet = false;
          await stream.write(": keepalive\n\n");
        } else {
          await new Promise<void>((resolve) => { wake = resolve; });
        }
      }
      if (erased && !over) await send({ kind: "gap", gap: erased });
    } finally {
      release();
    }
  });
}
