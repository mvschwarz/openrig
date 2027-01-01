// Live's one upstream: the daemon publishes each event once, and the Studio host holds ONE connection to it and fans it out to every open
// page, with no new polling. A Studio host is one per Core (owner-only), so one upstream per host is one per Core.
// - The upstream is the daemon's own SSE (/api/events?types=…), opened when the first subscriber arrives (a Live, Work or Needs you page)
//   and closed CLOSE_AFTER_MS after the last one leaves. Nobody watching costs the daemon nothing.
// - Each subscriber gets the events in batches (BATCH_MS), with its own queue capped at QUEUE_CAP: a slow tab loses its oldest events and
//   is told so ("gap"), so it re-reads, and it never slows the daemon or another tab.
// - A dropped upstream reconnects with Last-Event-ID, backing off while anyone is still subscribed. Subscribers are told when it's down,
//   so a page falls back to its poll, and when it's back.
// - Replay (scrubbing the last night) is bounded pages, asked for by the page; never part of the live stream.

import { stuckOf } from "./places/work.mjs";   // Work's own Stuck rule over Core's pickup: the one Live says

/** The event types Live, Work and Needs you draw from: queue transitions, messages between agents, a wake's outcome and Needs you. */
export const LIVE_TYPES = Object.freeze(["queue.", "qitem.", "chat.message", "agent.activity", "wake."]);
/** What the live stream carries to open pages: Live's types, plus Core's word that a turn-on is about to restart Studio
 *  (studio.app_turning_on), so every page says "Studio is restarting to add <app>" while it's down. Live's replayed history keeps LIVE_TYPES. */
export const STREAM_TYPES = Object.freeze([...LIVE_TYPES, "studio.app_turning_on"]);
export const CLOSE_AFTER_MS = 30_000, BATCH_MS = 500, QUEUE_CAP = 500, RETRY_MS = Object.freeze([1_000, 2_000, 5_000, 15_000, 30_000]);

/** One SSE block's fields from text: { id, event, data } per complete block; the rest is returned to keep. */
export function parseSse(buffer) {
  const blocks = buffer.split("\n\n"), rest = blocks.pop() ?? "", out = [];
  for (const block of blocks) {
    let id = null, event = "message", data = "";
    for (const line of block.split("\n")) {
      if (line.startsWith(":")) continue;   // a comment (keep-alive)
      const i = line.indexOf(":"), field = i < 0 ? line : line.slice(0, i), value = i < 0 ? "" : line.slice(i + 1).replace(/^ /, "");
      if (field === "id") id = value; else if (field === "event") event = value; else if (field === "data") data += (data ? "\n" : "") + value;
    }
    if (data) out.push({ id, event, data });
  }
  return { events: out, rest };
}

/**
 * The host's one upstream. { daemon: base URL, bearer, fetchImpl, types, now, setTimer, clearTimer } -> { subscribe(send), state(), close() }.
 * subscribe(send): send(batch) gets { events: [parsed event…] } or { status: "up" | "down" | "gap" }; returns the unsubscribe.
 */
// Timers never hold the host's process open on their own.
const unrefTimer = (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; };
export function createLiveHub({ daemon, bearer = "", fetchImpl = fetch, types = STREAM_TYPES, closeAfterMs = CLOSE_AFTER_MS, batchMs = BATCH_MS,
  queueCap = QUEUE_CAP, setTimer = unrefTimer, clearTimer = clearTimeout } = {}) {
  const subs = new Map();   // send -> { queue: [], timer, gap }
  let abort = null, lastId = null, status = "closed", closeTimer = null, retryTimer = null, tries = 0, opened = 0;

  const tell = (msg) => { for (const send of subs.keys()) { try { send(msg); } catch { /* a page that went away is removed by its own close */ } } };
  const flush = (send) => {
    const s = subs.get(send); if (!s) return;
    s.timer = null;
    if (s.gap) { s.gap = false; try { send({ status: "gap" }); } catch { /* gone */ } }
    if (!s.queue.length) return;
    const events = s.queue.splice(0);
    try { send({ events }); } catch { /* gone */ }
  };
  const deliver = (event) => {
    for (const [send, s] of subs) {
      s.queue.push(event);
      if (s.queue.length > queueCap) { s.queue.splice(0, s.queue.length - queueCap); s.gap = true; }
      if (!s.timer) s.timer = setTimer(() => flush(send), batchMs);
    }
  };

  async function open() {
    if (abort || !subs.size) return;
    const ctl = new AbortController(); abort = ctl;
    const url = `${daemon}/api/events?types=${encodeURIComponent(types.join(","))}&replay=0`;
    try {
      const res = await fetchImpl(url, { headers: { accept: "text/event-stream", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...(lastId ? { "last-event-id": lastId } : {}) }, signal: ctl.signal });
      if (!res.ok || !res.body) throw new Error(`the daemon answered ${res.status}`);
      status = "up"; tries = 0; opened++; tell({ status: "up" });
      const reader = res.body.getReader(), decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const { events, rest } = parseSse(buffer); buffer = rest;
        for (const e of events) {
          if (e.id) lastId = e.id;
          let parsed; try { parsed = JSON.parse(e.data); } catch { continue; }
          deliver(parsed);
        }
      }
      throw new Error("the daemon closed the stream");
    } catch {
      if (abort !== ctl) return;   // closed on purpose
      abort = null;
      if (!subs.size) { status = "closed"; return; }
      if (status !== "down") { status = "down"; tell({ status: "down" }); }
      const wait = RETRY_MS[Math.min(tries++, RETRY_MS.length - 1)];
      retryTimer = setTimer(() => { retryTimer = null; open(); }, wait);
    }
  }
  function shut() {
    closeTimer = null;
    if (subs.size) return;
    if (retryTimer) { clearTimer(retryTimer); retryTimer = null; }
    const a = abort; abort = null; status = "closed";
    // A deliberate close forgets where it was: reopening hours later starts from now (pages catch up what a page needs), never a replay of
    // everything since, which the host would cut to its last 500 anyway. Only an unplanned drop resumes by Last-Event-ID.
    lastId = "";
    try { a?.abort(); } catch { /* already gone */ }
  }

  return {
    subscribe(send) {
      subs.set(send, { queue: [], timer: null, gap: false });
      if (closeTimer) { clearTimer(closeTimer); closeTimer = null; }
      if (status === "up") { try { send({ status: "up" }); } catch { /* gone */ } }
      if (!abort && !retryTimer) open();
      return () => {
        const s = subs.get(send); if (s?.timer) clearTimer(s.timer);
        subs.delete(send);
        if (!subs.size && !closeTimer) closeTimer = setTimer(shut, closeAfterMs);
      };
    },
    state: () => ({ status, subscribers: subs.size, opened, lastId }),
    close() { subs.clear(); if (closeTimer) clearTimer(closeTimer); shut(); },
  };
}

/** GET /api/live/stream: one page's subscription, as SSE. Each batch is one "batch" event; status changes are "status" events; a comment
 *  every KEEPALIVE_MS keeps proxies from closing an idle stream. Ends when the page goes (and, behind a door, when its sign-in ends), or
 *  when the page stops reading it (STREAM_BUFFER_MAX). */
export const KEEPALIVE_MS = 25_000;
/** A page that has stopped reading its stream (a frozen tab, or a connection something holds open without reading) has its stream ended
 *  once more than this is waiting to be sent to it. Otherwise every batch would wait in the host's memory with no limit, because the hub's
 *  own cap empties into the response each flush. The page's browser reconnects by itself, and the host's "up" then makes each place catch
 *  up (web/live.mjs), as after any drop. Only that one page's stream ends; every other page and the upstream carry on. */
export const STREAM_BUFFER_MAX = 1024 * 1024;
export function serveLive(req, res, hub, { setTimer = setInterval, clearTimer = clearInterval, bufferMax = STREAM_BUFFER_MAX } = {}) {
  if (req.aborted || res.destroyed) return () => {};
  res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" });
  res.write(": live\n\n");
  const write = (/** @type {string} */ text) => { if (res.write(text) === false && (res.writableLength ?? 0) > bufferMax) res.destroy(); };
  const send = (msg) => {
    if (msg.events) write(`event: batch\ndata: ${JSON.stringify(msg.events)}\n\n`);
    else write(`event: status\ndata: ${JSON.stringify({ status: msg.status })}\n\n`);
  };
  const off = hub.subscribe(send);
  const ka = setTimer(() => { try { write(": keep-alive\n\n"); } catch { /* closing */ } }, KEEPALIVE_MS);
  let ended = false;
  const end = () => { if (ended) return; ended = true; clearTimer(ka); off(); };
  // IncomingMessage may already have completed while the host checked the door. The response owns this long-lived stream.
  res.on("close", end);
  req.on("aborted", end);
  if (req.aborted || res.destroyed) end();
  return end;
}

// Live's reads beside the stream (one event log, applied up to a moment, drives live,
// catch-up, pause and replay):
// - GET /api/live/usual: what's usual (the daemon's /api/queue/usual: each agent's median pickup and finish over 7 days, none without
//   enough history; each team's steps per hour of day), cached USUAL_TTL_MS, so opening Live again costs the daemon nothing new.
// - GET /api/live/page?after=<seq>|since=<ISO>[&until=<ISO>][&limit=]: a bounded page of the log, Live's types only (the daemon's
//   /api/events/page). Catch-up reads from where the viewer left off; replay reads a past range. Only when a page asks.
// - GET /api/live/stuck: Core's stuck judgement for the requests open now, by Work's own rule (stuckOf over each row's pickup and next
//   backstop, so Live and Work agree on a Core whose rows carry its pickup; an older Core without it can have Work call an old blocked row
//   stuck, and this read leaves blocked rows out): { stuck: { <id>: { kind, since, at } }, at, more }, each judgement's at being when
//   its read began. The claimed rows are read every STUCK_TTL_MS and the waiting rows (in full, for the backstop) every WAITING_TTL_MS,
//   each in one read of up to OPEN_MAX rows; one read is shared by every tab, and a read in flight too. more: still cut short at OPEN_MAX;
//   cut: { waiting, claimed }, which list was.
// - GET /api/live/seen, PUT /api/live/seen {seq}: where the viewer left off, kept in the host's data folder. A Studio has one admitted
//   viewer today (viewerOf), so it is one point per host; per person behind a door waits for the door's person.
export const USUAL_TTL_MS = 10 * 60_000, STUCK_TTL_MS = 60_000, WAITING_TTL_MS = 5 * 60_000, OPEN_MAX = 10_000;
/** The open snapshot's bounded read: a first page of OPEN_FIRST rows under the host's usual wait, then, only when that page is full, the
 *  whole list (up to OPEN_MAX) with OPEN_READ_MS to finish. On a busy machine one read of 10,000 rows can pass the usual 15 s, and a failed
 *  read showed nothing at all. Now the whole read failing still answers the first page, said as not whole (more), and only a first page that
 *  can't be read is a failure. */
export const OPEN_FIRST = 500, OPEN_READ_MS = 45_000;
/** The shared stuck read's own limit per daemon read. It's cached and made one at a time for every tab, so it can wait longer than a page's
 *  own read: on a busy machine Core's claimed list alone took 17.7 s, past the host's usual 15 s, and a read that can't finish leaves Live
 *  and Work saying different things. Finished but cut short, it says so (more, cut). A Work page waits for it no longer than its own 15 s
 *  (work.mjs WORK_STUCK_WAIT_MS): on a cold read past that, that page says it couldn't check, and the next one uses the finished read. Live's
 *  stuck words read it in the background and never hold its first load. */
export const STUCK_READ_MS = 60_000;
export function createLiveReads({ daemon, file = null, now = () => Date.now(), readFile, writeFile, types = LIVE_TYPES } = {}) {
  let usual = null, usualAt = 0, seen = null, stuck = null, stuckAt = 0, stuckRead = null, waitingRead = /** @type {{ at: number, rows: any[], more: boolean } | null} */ (null);
  const loadSeen = () => {
    if (seen !== null) return seen;
    seen = 0;
    if (file && readFile) { try { const v = JSON.parse(String(readFile(file))); if (Number.isSafeInteger(v?.seq) && v.seq >= 0) seen = v.seq; } catch { /* none yet */ } }
    return seen;
  };
  /** A list read whole in one read of up to OPEN_MAX rows (growing a limit would read the first rows again each time): { status, rows,
   *  more } (more: cut short at OPEN_MAX). @param {string} q */
  const readAll = async (q) => {
    const r = await daemon(`/api/queue/list?${q}&limit=${OPEN_MAX}`, STUCK_READ_MS);
    if (r.status !== 200 || !Array.isArray(r.body)) return { status: r.status === 200 ? 502 : r.status, rows: [], more: false };
    return { status: 200, rows: r.body, more: r.body.length >= OPEN_MAX };
  };
  return {
    async usual() {
      if (usual && now() - usualAt < USUAL_TTL_MS) return { status: 200, body: usual };
      const r = await daemon("/api/queue/usual");
      if (r.status === 200 && r.body) { usual = r.body; usualAt = now(); }
      return r.status === 200 ? { status: 200, body: r.body } : { status: r.status === 404 ? 501 : 502, body: { ok: false, why: "This computer's OpenRig can't say what's usual yet." } };
    },
    async stuck() {
      if (stuck && now() - stuckAt < STUCK_TTL_MS) return { status: 200, body: stuck };
      stuckRead ??= (async () => {
        try {
          // The rows Work's rule can call stuck: claimed rows compact (they keep Core's pickup: a stalled claim) every read, and waiting
          // rows in full (compact leaves out the waiting view's next backstop, which "unclaimed past its backstop" needs) every
          // WAITING_TTL_MS: that view is the costly part of a row, and a backstop plays out over far longer. A blocked row Core reads as
          // parked, never stuck, so it isn't read. Each list is one read of up to OPEN_MAX rows, so a busy machine isn't cut short.
          // Each judgement carries when its read began (at), not when it ended: a move the log shows from that second on may not be in it,
          // so a page retires the judgement (live-stuck.mjs stuckNowOf).
          const at = now(), waitingDue = !waitingRead || at - waitingRead.at >= WAITING_TTL_MS;
          const [waiting, claimed] = await Promise.all([waitingDue ? readAll("state=pending") : null, readAll("state=in-progress&compact=1")]);
          const failed = [waiting, claimed].find((x) => x && x.status !== 200);
          if (failed) return { status: failed.status === 404 ? 501 : 502, body: { ok: false, why: "This computer's OpenRig can't say what's stuck right now." } };
          if (waiting) waitingRead = { at, rows: waiting.rows, more: waiting.more };
          const out = {}, held = /** @type {{ at: number, rows: any[], more: boolean }} */ (waitingRead), c = /** @type {{ rows: any[], more: boolean }} */ (claimed);
          for (const [rows, readAt] of [[held.rows, held.at], [c.rows, at]]) for (const row of rows) {
            const st = typeof row?.qitemId === "string" ? stuckOf(row, at) : null;
            if (st) out[row.qitemId] = { ...st, at: new Date(readAt).toISOString() };
          }
          // more: either list was cut short at OPEN_MAX; cut says which, so a reader keeps what the whole list establishes (a stalled claim
          // when only the waiting list was cut).
          stuck = { stuck: out, at: new Date(at).toISOString(), more: held.more || c.more, cut: { waiting: held.more, claimed: c.more } }; stuckAt = at;
          return { status: 200, body: stuck };
        } finally { stuckRead = null; }
      })();
      return stuckRead;
    },
    async page(query) {
      const q = new URLSearchParams();
      for (const k of ["after", "since", "until", "limit"]) { const v = query.get(k); if (v) q.set(k, v); }
      q.set("types", types.join(","));
      const r = await daemon(`/api/events/page?${q}`);
      return r.status === 200 ? r : { status: r.status === 404 ? 501 : 502, body: { ok: false, why: "This computer's OpenRig can't read its history for Live yet." } };
    },
    // The requests open now, as the log's own steps (an ask at its creation, and a claim when it's being worked), so the opening log holds
    // every open request however long ago it was asked; the window's events then apply on top (a replayed ask deals no second lane).
    async open() {
      // When the reads began, by this machine's clock (the daemon's): a request asked after it may be missing from the snapshot, so a
      // reader infers nothing from its absence (at).
      const at = new Date(now()).toISOString();
      // Old open requests can predate every replay page, so the snapshot is read whole: a first page under the usual wait, then (only when
      // it's full) the whole list in one read with longer to finish (OPEN_READ_MS), so the first rows are read twice at most, never doubling.
      // A whole read that fails or runs out of time still answers the first page, with more: a partial list, never a failure and never
      // "nothing open". Only a first page that can't be read is a failure.
      const list = (/** @type {number} */ limit, /** @type {number | undefined} */ ms) => daemon(`/api/queue/list?state=pending,in-progress,blocked&compact=1&limit=${limit}`, ms);
      const first = await list(OPEN_FIRST);
      if (first.status !== 200 || !Array.isArray(first.body)) return { status: first.status === 404 ? 501 : 502, body: { ok: false, why: "This computer's OpenRig can't list its open requests." } };
      let rows = first.body, more = false;
      if (rows.length >= OPEN_FIRST) {
        const whole = await list(OPEN_MAX, OPEN_READ_MS);
        if (whole.status === 200 && Array.isArray(whole.body)) { rows = whole.body; more = rows.length >= OPEN_MAX; } else more = true;
      }
      const r = { body: rows };
      const steps = [];
      for (const q of r.body) {
        if (!q?.qitemId || typeof q.tsCreated !== "string") continue;
        // The newest place tag of each kind (tags are add-only, so a re-file leaves both and the last says where it is now): the daemon's
        // placeTagOf rule, which queue events use too.
        const tags = Array.isArray(q.tags) ? q.tags : [], tag = (p) => { const t = tags.findLast((x) => typeof x === "string" && x.startsWith(p) && x.length > p.length); return t ? t.slice(p.length) : null; };
        steps.push({ type: "queue.created", qitemId: q.qitemId, createdAt: q.tsCreated, sourceSession: q.sourceSession, destinationSession: q.destinationSession,
          summary: q.summary ?? null, project: tag("project:"), mission: tag("mission:"), slice: tag("slice:"),
          // Every mission it's in, as the daemon's events carry it (a service's row has both homes).
          missions: [...new Set(tags.filter((x) => typeof x === "string" && x.startsWith("mission:") && x.length > 8).map((x) => x.slice(8)))], opening: true });
        if (q.state === "in-progress" && typeof q.tsUpdated === "string") steps.push({ type: "queue.claimed", qitemId: q.qitemId, createdAt: q.tsUpdated, destinationSession: q.destinationSession, opening: true });
        // Blocked: on hold (waiting on something else), never moving or stuck.
        if (q.state === "blocked") steps.push({ type: "queue.updated", qitemId: q.qitemId, createdAt: typeof q.tsUpdated === "string" ? q.tsUpdated : q.tsCreated, fromState: "pending", toState: "blocked", opening: true });
      }
      return { status: 200, body: { events: steps, more, at } };
    },
    seen: () => ({ seq: loadSeen() }),
    setSeen(seq) {
      if (!Number.isSafeInteger(seq) || seq < 0) return false;
      if (seq <= loadSeen()) return true;   // never moves back: two tabs, one point
      seen = seq;
      if (file && writeFile) { try { writeFile(file, JSON.stringify({ seq, at: new Date(now()).toISOString() })); } catch { /* kept in memory */ } }
      return true;
    },
  };
}
