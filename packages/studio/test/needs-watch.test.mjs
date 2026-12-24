// The shared Needs-you watch's own behaviour, with its time and feeds injected: one read per trigger (never one per
// subscriber or per event in a burst), the place's today-pausing while hidden when alerts are off, and the watch reading
// wherever the person is — hidden included — when alerts are on.
import test from "node:test";
import assert from "node:assert/strict";
import { needsWatch } from "../web/shell/needs-watch.mjs";

const fakeTiming = () => {
  let now = 0;
  const jobs = [];
  return {
    now: () => now,
    delay: (fn, ms) => { const j = { fn, at: now + ms, cancelled: false, done: false }; jobs.push(j); return j; },
    clear: (j) => { if (j) j.cancelled = true; },
    advance: (ms) => { const end = now + ms; for (;;) { const next = jobs.filter((j) => !j.cancelled && !j.done && j.at <= end).sort((a, b) => a.at - b.at)[0]; if (!next) break; next.done = true; now = next.at; next.fn(); } now = end; },
    pending: () => jobs.filter((j) => !j.cancelled && !j.done),
  };
};

const flush = () => new Promise((r) => setImmediate(r));

const setup = (o = {}) => {
  const t = fakeTiming();
  const listeners = [];
  const live = { listen: (fn) => { listeners.push(fn); return () => {}; } };
  const reads = { n: 0 };
  const got = [];
  const w = needsWatch({ live, read: async () => { reads.n++; return { known: true, items: [] }; }, pollMs: () => 30_000, timing: t,
    doc: o.doc ?? { visibilityState: "visible", addEventListener: () => {}, removeEventListener: () => {} }, ...o });
  const say = (msg) => listeners.forEach((fn) => fn(msg));
  const move = () => say({ events: [{ type: "queue.created", destinationSession: "rosa@external" }] });
  return { t, w, reads, got, move, say };
};

test("alerts off, nowhere mounted: a movesNeeds event reads nothing (today: no items loop off-place)", async () => {
  const { t, w, reads, move } = setup();
  w.arm(false);
  move(); t.advance(10_000);
  assert.equal(reads.n, 0);
});

test("mounted with alerts off (today's place): the poll reads; hidden, it pauses", async () => {
  const doc = { visibilityState: "visible", addEventListener: () => {}, removeEventListener: () => {} };
  const { t, w, reads } = setup({ doc });
  const un = w.mount();
  t.advance(30_000);
  await flush();
  assert.equal(reads.n, 1, "the poll floor read once");
  doc.visibilityState = "hidden";
  t.advance(120_000);
  assert.equal(reads.n, 1, "hidden with alerts off: paused, as today");
  doc.visibilityState = "visible";
  t.advance(30_000);
  await flush();
  assert.equal(reads.n, 2);
  un();
});

test("mounted with alerts off: returning to the tab reads once (the place's today read-on-show)", async () => {
  const vis = [];
  const doc = { visibilityState: "hidden", addEventListener: (ev, fn) => { if (ev === "visibilitychange") vis.push(fn); }, removeEventListener: () => {} };
  const { t, w, reads } = setup({ doc });
  const un = w.mount();
  t.advance(120_000);
  assert.equal(reads.n, 0, "hidden with alerts off: paused, as today");
  doc.visibilityState = "visible";
  vis.forEach((fn) => fn());
  t.advance(10_000);
  await flush();
  assert.equal(reads.n, 1, "the return read the place's own onShow used to make");
  un();
});

test("alerts on, the page mounted then unmounted: the poll keeps reading (other machines' items still need it)", async () => {
  const { t, w, reads } = setup();
  w.arm(true);
  const un = w.mount();
  t.advance(30_000); await flush();
  const r0 = reads.n;
  un();
  t.advance(30_000); await flush();
  assert.ok(reads.n > r0, `unmounted but still armed: the poll continues (${reads.n} vs ${r0})`);
});

test("page mounted, alerts on then off: the poll keeps reading (the page's own loop)", async () => {
  const { t, w, reads } = setup();
  const un = w.mount();
  w.arm(true);
  w.arm(false);
  t.advance(30_000); await flush();
  assert.ok(reads.n >= 1, `mounted with alerts turned off: the poll reads (${reads.n})`);
  un();
});

test("alerts on, unmounted: the poll reads wherever the person is, hidden included", async () => {
  const doc = { visibilityState: "hidden", addEventListener: () => {}, removeEventListener: () => {} };
  const { t, w, reads } = setup({ doc });
  w.arm(true);
  t.advance(30_000);
  await flush();
  assert.ok(reads.n >= 1, `hidden and off-place still reads (${reads.n})`);
});

test("one read per trigger, not per subscriber: two subscribers, one movesNeeds burst", async () => {
  const { t, w, reads, move, got } = setup();
  const un1 = w.add((d) => got.push(["a", d]));
  const un2 = w.add((d) => got.push(["b", d]));
  w.arm(true);
  for (let i = 0; i < 5; i++) move();
  t.advance(10_000);
  await flush();
  assert.equal(reads.n, 1, "the burst made one read");
  assert.equal(got.length, 2, "each subscriber heard the one read once");
  un1(); un2();
});

test("a live event that moves nobody's needs reads nothing", async () => {
  const { t, w, reads, say } = setup();
  w.arm(true);
  say({ events: [{ type: "queue.created", destinationSession: "agent@rig" }] });
  t.advance(10_000);
  assert.equal(reads.n, 0);
});

test("turning alerts off stops the watch's poll; the badge hook runs with each read", async () => {
  let badges = 0;
  const { t, w, reads } = setup({ onBadge: () => badges++ });
  w.arm(true);
  t.advance(30_000);
  await flush();
  assert.equal(reads.n, 1);
  assert.equal(badges, 1, "the badge refreshed through its own path with the read");
  w.arm(false);
  t.advance(120_000);
  assert.equal(reads.n, 1, "the poll stopped with the alerts");
});
