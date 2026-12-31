// Live's one upstream (server/live.mjs): the host holds ONE connection to the daemon's events while anyone is subscribed, fans it out in
// batches, caps each page's queue, reconnects with Last-Event-ID, and costs the daemon nothing when nobody watches.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { once } from "node:events";
import { createLiveHub, parseSse, serveLive, LIVE_TYPES, STREAM_TYPES } from "../server/live.mjs";

/** A fake daemon: each fetch opens a stream the test writes SSE text into. */
function fakeDaemon() {
  const opened = [];
  const fetchImpl = async (url, init) => {
    let ctl;
    const body = new ReadableStream({ start(c) { ctl = c; } });
    const conn = { url, init, write: (t) => ctl.enqueue(new TextEncoder().encode(t)), end: () => ctl.close(), fail: () => ctl.error(new Error("drop")), aborted: false };
    init.signal.addEventListener("abort", () => { conn.aborted = true; try { ctl.error(new Error("aborted")); } catch { /* closed */ } });
    opened.push(conn);
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  return { opened, fetchImpl };
}
/** Timers the test runs by hand. */
function clock() {
  let next = 1; const timers = new Map();
  return { setTimer: (fn, ms) => { const id = next++; timers.set(id, { fn, ms }); return id; }, clearTimer: (id) => timers.delete(id),
    run: (pred = () => true) => { for (const [id, t] of [...timers]) if (pred(t)) { timers.delete(id); t.fn(); } }, pending: () => [...timers.values()].map((t) => t.ms) };
}
const tick = () => new Promise((r) => setTimeout(r, 5));
const ev = (seq, type = "queue.created") => `id: ${seq}\ndata: ${JSON.stringify({ seq, type, qitemId: `q${seq}` })}\n\n`;

test("nobody subscribed: the daemon is never asked; one upstream for any number of pages, asking only for Live's types", async () => {
  const d = fakeDaemon(), c = clock();
  const hub = createLiveHub({ daemon: "http://127.0.0.1:7433", bearer: "tok", fetchImpl: d.fetchImpl, setTimer: c.setTimer, clearTimer: c.clearTimer });
  await tick();
  assert.equal(d.opened.length, 0, "zero cost with nobody watching");
  const a = [], b = [];
  hub.subscribe((m) => a.push(m)); hub.subscribe((m) => b.push(m)); hub.subscribe(() => {});
  await tick();
  assert.equal(d.opened.length, 1, "one upstream, three pages");
  const u = new URL(d.opened[0].url);
  assert.equal(u.pathname, "/api/events");
  // Live's types, plus Core's word that a turn-on is about to restart Studio (every open page says so; never in Live's replayed history).
  assert.equal(u.searchParams.get("types"), STREAM_TYPES.join(","));
  assert.deepEqual(STREAM_TYPES, [...LIVE_TYPES, "studio.app_turning_on"]);
  assert.ok(!LIVE_TYPES.includes("studio.app_turning_on"));
  assert.equal(u.searchParams.get("replay"), "0");
  assert.equal(d.opened[0].init.headers.authorization, "Bearer tok");
  d.opened[0].write(ev(1) + ev(2)); await tick();
  c.run((t) => t.ms === 500);
  assert.deepEqual(a.filter((m) => m.events).flatMap((m) => m.events.map((e) => e.seq)), [1, 2], "batched");
  assert.deepEqual(b.filter((m) => m.events).flatMap((m) => m.events.map((e) => e.seq)), [1, 2], "the same events for every page");
  assert.ok(a.some((m) => m.status === "up"));
});

test("the last page leaving closes the upstream after the grace; a page back within it keeps the same one", async () => {
  const d = fakeDaemon(), c = clock();
  const hub = createLiveHub({ daemon: "http://d", fetchImpl: d.fetchImpl, setTimer: c.setTimer, clearTimer: c.clearTimer });
  let off = hub.subscribe(() => {}); await tick();
  off();
  assert.deepEqual(c.pending(), [30_000], "a close is scheduled, not immediate");
  off = hub.subscribe(() => {}); await tick();
  assert.deepEqual(c.pending(), [], "back within the grace: the close is cancelled");
  assert.equal(d.opened.length, 1);
  off(); c.run((t) => t.ms === 30_000); await tick();
  assert.equal(d.opened[0].aborted, true, "closed after the grace");
  assert.equal(hub.state().status, "closed");
});

test("real HTTP: a client leaving releases its subscription after the request itself has already completed", async (t) => {
  let active = 0;
  const hub = { subscribe() { active++; return () => { active--; }; } };
  const server = http.createServer(async (req, res) => {
    req.resume(); await once(req, "end");
    await new Promise((r) => setImmediate(r));
    serveLive(req, res, hub, { setTimer: (fn) => { const timer = setInterval(fn, 1000); timer.unref(); return timer; }, clearTimer: clearInterval });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const ac = new AbortController();
  const response = await fetch(`http://127.0.0.1:${server.address().port}/stream`, { signal: ac.signal });
  await response.body.getReader().read();
  assert.equal(active, 1);
  ac.abort();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(active, 0, "the response closing releases the subscriber; IncomingMessage close already happened");
});

test("a slow page's queue is capped: it loses its oldest events and is told there's a gap, so it re-reads", async () => {
  const d = fakeDaemon(), c = clock();
  const hub = createLiveHub({ daemon: "http://d", fetchImpl: d.fetchImpl, setTimer: c.setTimer, clearTimer: c.clearTimer, queueCap: 3 });
  const got = []; hub.subscribe((m) => got.push(m)); await tick();
  d.opened[0].write([1, 2, 3, 4, 5].map((n) => ev(n)).join("")); await tick();
  c.run((t) => t.ms === 500);
  assert.ok(got.some((m) => m.status === "gap"));
  assert.deepEqual(got.filter((m) => m.events).flatMap((m) => m.events.map((e) => e.seq)), [3, 4, 5]);
});

test("a dropped upstream says down, reconnects with Last-Event-ID, and says up again", async () => {
  const d = fakeDaemon(), c = clock();
  const hub = createLiveHub({ daemon: "http://d", fetchImpl: d.fetchImpl, setTimer: c.setTimer, clearTimer: c.clearTimer });
  const got = []; hub.subscribe((m) => got.push(m)); await tick();
  d.opened[0].write(ev(7)); await tick();
  d.opened[0].fail(); await tick();
  assert.ok(got.some((m) => m.status === "down"), "a page falls back to its poll while it's down");
  c.run((t) => t.ms === 1_000); await tick();
  assert.equal(d.opened.length, 2);
  assert.equal(d.opened[1].init.headers["last-event-id"], "7", "resumes where it left off");
  assert.equal(got.filter((m) => m.status === "up").length, 2);
});

test("a deliberate close forgets where it was: reopening later starts from now, never a replay of everything since", async () => {
  const d = fakeDaemon(), c = clock();
  const hub = createLiveHub({ daemon: "http://d", fetchImpl: d.fetchImpl, setTimer: c.setTimer, clearTimer: c.clearTimer });
  let off = hub.subscribe(() => {}); await tick();
  d.opened[0].write(ev(42)); await tick();
  off(); c.run((t) => t.ms === 30_000); await tick();
  assert.equal(hub.state().status, "closed");
  off = hub.subscribe(() => {}); await tick();
  assert.equal(d.opened.length, 2);
  assert.equal(d.opened[1].init.headers["last-event-id"], undefined, "no stale Last-Event-ID after a close on purpose");
  off();
});

test("parseSse reads blocks, joins multi-line data, skips comments, keeps an incomplete tail", () => {
  const { events, rest } = parseSse(": keep-alive\n\nid: 3\nevent: x\ndata: {\"a\":\ndata: 1}\n\nid: 4\ndata: par");
  assert.deepEqual(events, [{ id: "3", event: "x", data: "{\"a\":\n1}" }]);
  assert.equal(rest, "id: 4\ndata: par");
});

test("serveLive writes batches and status as SSE events, keeps alive, and unsubscribes when the page goes", () => {
  const written = []; let closeFn = null, offCalled = false, sendFn = null;
  const res = { writeHead: (s, h) => written.push(["head", s, h["content-type"]]), write: (t) => written.push(t), on: (e, f) => { if (e === "close") closeFn = f; } };
  const req = { on: () => {} };
  const hub = { subscribe: (send) => { sendFn = send; return () => { offCalled = true; }; } };
  serveLive(req, res, hub, { setTimer: () => 1, clearTimer: () => {} });
  sendFn({ status: "up" }); sendFn({ events: [{ seq: 1 }] });
  assert.deepEqual(written[0], ["head", 200, "text/event-stream; charset=utf-8"]);
  assert.ok(written.includes('event: status\ndata: {"status":"up"}\n\n'));
  assert.ok(written.includes('event: batch\ndata: [{"seq":1}]\n\n'));
  closeFn();
  assert.equal(offCalled, true);
});

test("real HTTP: a page that stops reading its stream has it ended once about the cap is waiting for it; the host doesn't keep every batch", async (t) => {
  let sendFn = null, active = 0, served = null;
  const hub = { subscribe(send) { sendFn = send; active++; return () => { active--; }; } };
  const server = http.createServer((req, res) => { served = res; serveLive(req, res, hub, { bufferMax: 256 * 1024, setTimer: () => 0, clearTimer: () => {} }); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  // A page that asked for its stream and then stopped reading it: nothing it is sent leaves the host once the connection's buffers are full.
  const page = net.connect(server.address().port, "127.0.0.1");
  await once(page, "connect");
  page.write("GET /api/live/stream HTTP/1.1\r\nHost: studio\r\n\r\n");
  page.pause();
  t.after(() => page.destroy());
  for (let i = 0; i < 200 && !sendFn; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(sendFn, "subscribed");
  const batch = [{ seq: 1, type: "queue.created", summary: "x".repeat(64 * 1024) }];
  let most = 0;
  for (let i = 0; i < 600 && !served.destroyed; i++) {
    sendFn({ events: batch });
    most = Math.max(most, served.writableLength);
    if (i % 8 === 0) await new Promise((r) => setImmediate(r));
  }
  assert.equal(served.destroyed, true, "its stream was ended");
  assert.ok(most < 256 * 1024 + 2 * 70 * 1024, `at most the cap and a batch waited for it (${most} bytes)`);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(active, 0, "and its subscription released, so the hub stops queueing for it");
});

test("a page reading slowly keeps its stream: a write that waits under the cap ends nothing", () => {
  let waiting = 0, destroyed = false, sendFn = null;
  const res = { writeHead() {}, write: (text) => { waiting += text.length; return false; }, get writableLength() { return waiting; }, destroy() { destroyed = true; }, on() {} };
  serveLive({ on() {} }, res, { subscribe: (send) => { sendFn = send; return () => {}; } }, { bufferMax: 1000, setTimer: () => 0, clearTimer: () => {} });
  sendFn({ events: [{ seq: 1 }] }); sendFn({ status: "up" });
  assert.equal(destroyed, false, "under the cap: still open, however slow");
  sendFn({ events: [{ seq: 2, summary: "x".repeat(1000) }] });
  assert.equal(destroyed, true, "past the cap: ended");
});
