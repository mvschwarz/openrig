// Work's open item and Live's one upstream (web/live.mjs, server/live.mjs): the poll is the floor, stream or no stream (the read also
// refreshes the assignee's roster row, which this machine's stream never carries); an event naming the item, or a gap, only brings the
// next read sooner.
import test from "node:test";
import assert from "node:assert/strict";
import { followItem } from "../web/places/work/index.mjs";
import { liveClient, aboutItem } from "../web/live.mjs";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const item = { id: "qitem-live-1", title: "Draft", state: "pending", open: true, updatedAt: "2026-12-20T07:00:00Z", assignee: { kind: "you" } };
function fakeLive() {
  const fns = new Set();
  return { listen: (fn) => { fns.add(fn); return () => fns.delete(fn); }, send: (m) => { for (const f of fns) f(m); }, count: () => fns.size };
}

test("the poll keeps running while Live is up (the floor); an event about this item brings one read sooner, a gap reads at once", async () => {
  const live = fakeLive(), ctrl = new AbortController(), win = { document: { visibilityState: "visible" } };
  let reads = 0;
  const ctx = { api: async () => { reads++; return { item: { ...item } }; } };
  live.send({ status: "up" });
  followItem(item.id, item, ctx, ctrl.signal, () => {}, { win, everyMs: 500, maxMs: 500, feed: live });
  try {
    await wait(30); assert.equal(reads, 0, "the first read waits for its poll");
    await wait(500); assert.equal(reads, 1, "the poll runs while the stream is up");
    live.send({ events: [{ type: "queue.updated", qitemId: "qitem-other" }] }); await wait(30);
    assert.equal(reads, 1, "an event about another item reads nothing");
    for (let n = 0; n < 5; n++) live.send({ events: [{ type: "queue.updated", qitemId: item.id }] });
    await wait(600); assert.equal(reads, 2, "a burst adds no read of its own when the poll is due sooner: one read");
    live.send({ status: "gap" }); await wait(20);
    assert.equal(reads, 3, "a gap reads it at once");
    ctrl.abort(); const n = reads; await wait(600);
    assert.equal(reads, n, "leaving stops it");
    assert.equal(live.count(), 0, "and stops listening");
  } finally { ctrl.abort(); }
});

test("an event brings a slow poll's read forward: with a long poll, an event about the item reads it after a second", async () => {
  const live = fakeLive(), ctrl = new AbortController();
  let reads = 0;
  followItem(item.id, item, { api: async () => { reads++; return { item }; } }, ctrl.signal, () => {}, { win: { document: { visibilityState: "visible" } }, everyMs: 60_000, maxMs: 60_000, feed: live });
  try {
    live.send({ status: "up" }); live.send({ events: [{ type: "queue.claimed", qitemId: item.id }] });
    await wait(1_100); assert.equal(reads, 1, "one read about a second after the event, long before the minute's poll");
  } finally { ctrl.abort(); }
});

test("liveClient: one EventSource per window, opened by the first listener and closed by the last; null without EventSource", () => {
  assert.equal(liveClient({}), null);
  const made = [];
  class ES { constructor(u) { this.u = u; this.l = {}; made.push(this); } addEventListener(t, f) { this.l[t] = f; } close() { this.closed = true; } }
  const win = { EventSource: ES };
  const c = liveClient(win);
  assert.equal(liveClient(win), c, "one per window");
  const got = [];
  const off1 = c.listen((m) => got.push(m)), off2 = c.listen(() => {});
  assert.equal(made.length, 1); assert.equal(made[0].u, "/api/live/stream");
  made[0].l.status({ data: '{"status":"up"}' });
  made[0].l.batch({ data: '[{"type":"queue.created","qitemId":"q1"}]' });
  assert.deepEqual(got, [{ status: "up" }, { events: [{ type: "queue.created", qitemId: "q1" }] }]);
  off1(); assert.notEqual(made[0].closed, true);
  off2(); assert.equal(made[0].closed, true, "closed with the last listener");
  assert.equal(aboutItem({ qitemId: "q1" }, "q1"), true);
  assert.equal(aboutItem({ rigId: "r" }, "q1"), false);
});

test("a cached page closes its EventSource while away and reopens once on back/forward restore", () => {
  const made = [], handlers = {};
  class ES { constructor() { made.push(this); } addEventListener() {} close() { this.closed = true; } }
  const win = { EventSource: ES, addEventListener: (name, fn) => { handlers[name] = fn; } };
  const received = [];
  const c = liveClient(win), off = c.listen((m) => received.push(m));
  handlers.pagehide();
  assert.equal(made[0].closed, true);
  assert.equal(c.status(), "connecting");
  handlers.pageshow(); handlers.pageshow();
  assert.equal(made.length, 2, "one reconnect for the kept listeners");
  assert.deepEqual(received, [{ status: "gap" }], "the restored place reconciles changes missed while away");
  handlers.pagehide(); off(); handlers.pageshow();
  assert.equal(made.length, 2, "a page with no listeners stays closed");
});

test("reconciling a restored Work item notices its changed title even when the queue kept its progress timestamp", async () => {
  const live = fakeLive(), ctrl = new AbortController(); let changed = 0;
  followItem(item.id, item, { api: async () => ({ item: { ...item, title: "Revised draft" } }) }, ctrl.signal, () => { changed++; },
    { win: { document: { visibilityState: "visible" } }, feed: live });
  live.send({ status: "up" }); live.send({ status: "gap" });
  try { await wait(30); assert.equal(changed, 1); } finally { ctrl.abort(); }
});
