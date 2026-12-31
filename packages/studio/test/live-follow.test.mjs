// Live's log read (web/places/work/live-work.mjs followLog): history it couldn't read whole is said, never read as the whole night, and a
// request the log saw asked but never saw close isn't left waiting for ever.
import test from "node:test";
import assert from "node:assert/strict";
import { followLog, requestsAt } from "../web/places/work/live-work.mjs";

const NOW = Date.parse("2026-12-20T12:00:00Z");
const created = (seq, id, o = {}) => ({ seq, type: "queue.created", qitemId: id, createdAt: "2026-12-20T10:00:00Z", sourceSession: "lead@t", destinationSession: "maker@t", summary: id, mission: "m", slice: "s", gates: [], ...o });
const follow = (api) => followLog({ api }, new AbortController().signal, { win: {}, now: () => NOW, onSteps: () => {} });

test("a whole night reads as whole; a failed page, an older daemon (no pages), the page cap or pruned history reads as partial", async () => {
  const open = { events: [created(0, "o")] };
  const whole = await follow(async (p) => (p === "/api/live/open" ? open : { events: [created(1, "a")], more: false, next: 1 }));
  assert.equal(whole.historyPartial, false);
  const failed = await follow(async (p) => (p === "/api/live/open" ? open : null));
  assert.equal(failed.historyPartial, true, "a failed or missing page (an older daemon's 501)");
  const pruned = await follow(async (p) => (p === "/api/live/open" ? open : { events: [], more: false, next: 0, pruned: true }));
  assert.equal(pruned.historyPartial, true, "events pruned below the retention floor");
  let n = 0;
  const capped = await follow(async (p) => (p === "/api/live/open" ? open : { events: [created(++n, `c${n}`)], more: true, next: n }));
  assert.equal(capped.historyPartial, true, "the page cap reached with more to read");
});

test("asked in the log, not open now, its close never read: closed out of sight (unseen), never waiting for ever", async () => {
  const at = "2026-12-20T11:00:00Z";   // when the host began reading the open rows
  const log = await follow(async (p) => (p === "/api/live/open" ? { events: [created(0, "still-open")], at } : { events: [created(1, "gone"), created(2, "still-open")], more: false, next: 2 }));
  const now = requestsAt(log.steps(), NOW);
  assert.deepEqual([now.get("gone").st, now.get("gone").how], ["done", "unseen"]);
  assert.equal(now.get("still-open").st, "wait");
  // Without a whole open snapshot there's nothing to compare against: nothing is closed by guess.
  const partialOpen = await follow(async (p) => (p === "/api/live/open" ? { events: [], more: true } : { events: [created(1, "gone")], more: false, next: 1 }));
  assert.equal(requestsAt(partialOpen.steps(), NOW).get("gone").st, "wait");
});

test("a request asked while the open rows were being read isn't called closed for missing from them: only asks before the read began", async () => {
  // The daemon read the open rows at 11:00; a request was asked at 11:00:05, so the snapshot couldn't hold it; history (read after) does.
  const at = "2026-12-20T11:00:00Z", fresh = created(3, "new", { createdAt: "2026-12-20T11:00:05Z" });
  const log = await follow(async (p) => (p === "/api/live/open" ? { events: [], at } : { events: [created(1, "gone"), fresh], more: false, next: 3 }));
  const now = requestsAt(log.steps(), NOW);
  assert.equal(now.get("new").st, "wait", "still open in Core: never marked done");
  assert.ok(!now.get("new").closedUnseen, "nor marked as closed out of sight, which would hide its place in the replay");
  assert.ok(!log.steps().some((s) => s.id === "new" && s.k === "done"), "no close is made up for it");
  assert.deepEqual([now.get("gone").st, now.get("gone").how], ["done", "unseen"], "asked before the read: its absence means it closed");
  const claim = { seq: 4, type: "queue.claimed", qitemId: "new", createdAt: "2026-12-20T11:01:00Z", destinationSession: "maker@t" };
  assert.equal(requestsAt([...log.steps(), ...[claim].map((e) => ({ seq: 4, t: Date.parse(e.createdAt), id: "new", k: "claim", to: "maker@t" }))], NOW).get("new").st, "claim", "its later claim still applies");
  // A host that doesn't say when it read: nothing is inferred closed.
  const undated = await follow(async (p) => (p === "/api/live/open" ? { events: [] } : { events: [created(1, "gone")], more: false, next: 1 }));
  assert.equal(requestsAt(undated.steps(), NOW).get("gone").st, "wait");
});

test("a reconnect reads every page to the bound; a failed, capped or pruned catch-up says Behind live until one reads through", async () => {
  let es = null; class ES { constructor() { es = this; this.listeners = {}; } addEventListener(k, f) { this.listeners[k] = f; } close() {} }
  const statuses = [], asked = [];
  let pages = [];
  const api = async (p) => { if (p === "/api/live/open") return { events: [], at: "2026-12-20T11:00:00Z" }; if (p.includes("since=")) return { events: [], more: false, next: 0 }; asked.push(p); return pages.shift() ?? null; };
  const ac = new AbortController();
  await followLog({ api }, ac.signal, { win: { EventSource: ES }, now: () => NOW, onSteps: () => {}, onStatus: (s) => statuses.push(s) });
  assert.equal(statuses.at(-1), "behind", "a whole first read, but the stream hasn't said up: not Live yet");
  pages = [{ events: [], more: false, next: 0 }]; es.listeners.status({ data: JSON.stringify({ status: "up" }) }); for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
  assert.equal(statuses.at(-1), "up", "the stream says up and the log is read through: Live");
  const gap = async (p) => { pages = p; es.listeners.status({ data: JSON.stringify({ status: "gap" }) }); for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };
  await gap([null]); assert.equal(statuses.at(-1), "behind", "a catch-up page that failed");
  await gap([{ events: [created(5, "a")], more: true, next: 5 }, { events: [created(6, "b")], more: false, next: 6 }]);
  assert.equal(statuses.at(-1), "up", "the next catch-up read every page through: live again");
  await gap(Array.from({ length: 12 }, (_, i) => ({ events: [created(10 + i, `c${i}`)], more: true, next: 10 + i })));
  assert.equal(statuses.at(-1), "behind", "the bound reached with more to read");
  await gap([{ events: [], more: false, next: 30, pruned: true }]); assert.equal(statuses.at(-1), "behind", "events pruned in the gap");
  ac.abort();
});

test("a first read that was cut short starts Behind live, not Live", async () => {
  const statuses = [];
  await followLog({ api: async (p) => (p === "/api/live/open" ? { events: [], at: "2026-12-20T11:00:00Z" } : null) }, new AbortController().signal, { win: {}, now: () => NOW, onSteps: () => {}, onStatus: (s) => statuses.push(s) });
  assert.equal(statuses.at(-1), "behind");
});

// A stream that reports what the page reads back, and pages the test answers by hand (some held until the test lets them go).
function harness(openBody, pageFor) {
  let es = null; class ES { constructor() { es = this; this.listeners = {}; } addEventListener(k, f) { this.listeners[k] = f; } close() {} }
  const statuses = [], asked = [];
  const api = async (p) => { if (p === "/api/live/open") return openBody; asked.push(p); return pageFor(p, asked.length); };
  const ac = new AbortController();
  const run = followLog({ api }, ac.signal, { win: { EventSource: ES }, now: () => NOW, onSteps: () => {}, onStatus: (st) => statuses.push(st) });
  const tick = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };
  return { run, statuses, asked, ac, tick, status: (st) => es.listeners.status({ data: JSON.stringify({ status: st }) }), batch: (evs) => es.listeners.batch({ data: JSON.stringify(evs) }) };
}
const after = (p) => new URL(p, "http://x").searchParams.get("after");
const OPEN = { events: [], at: "2026-12-20T11:00:00Z" };

test("a capped or failed open snapshot, or a pruned opening page, stays Behind live after a catch-up reads the tail whole", async () => {
  for (const [what, open, first] of [["capped snapshot", { ...OPEN, more: true }, { events: [], more: false, next: 100 }], ["failed snapshot", null, { events: [], more: false, next: 100 }],
    ["pruned opening page", OPEN, { events: [created(5, "a")], more: false, next: 100, pruned: true }]]) {
    const h = harness(open, (p, n) => (n === 1 ? first : { events: [], more: false, next: 100 }));
    await h.run; assert.equal(h.statuses.at(-1), "behind", `${what}: behind after the opening read`);
    h.status("up"); await h.tick();
    assert.equal(h.statuses.at(-1), "behind", `${what}: a whole tail doesn't repair it`); assert.ok(!h.statuses.includes("up"), what);
    h.ac.abort();
  }
});

test("a catch-up never says Live before it reads through, and never overrides a stream that went down while it read", async () => {
  let let_go = () => {};
  const h = harness(OPEN, (p, n) => (n <= 2 ? { events: [], more: false, next: 100 } : new Promise((r) => { let_go = () => r({ events: [], more: false, next: 120 }); })));
  await h.run; h.status("up"); await h.tick(); assert.equal(h.statuses.at(-1), "up");
  const seen = h.statuses.length; h.status("gap"); await h.tick();
  assert.deepEqual([...new Set(h.statuses.slice(seen))], ["behind"], "a known gap: behind, with no Live in between");
  h.status("down"); await h.tick(); let_go(); await h.tick();
  assert.equal(h.statuses.at(-1), "down", "the read came back whole, but the stream is down: it says down");
  h.status("up"); await h.tick(); assert.equal(h.statuses.at(-1), "behind", "back: what came while it was down is owed");
  let_go(); await h.tick(); assert.equal(h.statuses.at(-1), "up", "and read through: Live");
  h.ac.abort();
});

test("a catch-up reads from its own cursor, the pages' next: a streamed event during a hole doesn't skip it, and a page that filtered everything out but moved on is read past", async () => {
  const lets = [];
  const h = harness(OPEN, (p, n) => (n <= 2 ? { events: [], more: false, next: 100 } : new Promise((r) => lets.push(r))));
  await h.run; h.status("up"); await h.tick(); h.status("gap"); await h.tick();
  assert.equal(after(h.asked.at(-1)), "100", "the catch-up starts where the pages left off");
  h.batch([created(300, "late")]); await h.tick();                       // a live event, while the hole 101..299 is still being read
  lets.shift()({ events: [created(150, "a")], more: true, next: 200 }); await h.tick();
  assert.equal(after(h.asked.at(-1)), "200", "the next page starts at the page's next, not the streamed 300");
  lets.shift()({ events: [], more: true, next: 260 }); await h.tick();
  assert.equal(after(h.asked.at(-1)), "260", "an empty page that moved on is read past");
  assert.equal(h.statuses.at(-1), "behind");
  lets.shift()({ events: [], more: false, next: 300 }); await h.tick();
  assert.equal(h.statuses.at(-1), "up", "read through to the end: Live");
  h.ac.abort();
});

test("a second gap while a catch-up is reading stays owed, and is read once that read ends", async () => {
  const lets = [];
  const h = harness(OPEN, (p, n) => (n <= 2 ? { events: [], more: false, next: 100 } : new Promise((r) => lets.push(r))));
  await h.run; h.status("up"); await h.tick(); h.status("gap"); await h.tick();
  h.status("gap"); await h.tick();                                        // another gap while the first catch-up waits
  lets.shift()({ events: [], more: false, next: 150 }); await h.tick();
  assert.equal(h.statuses.at(-1), "behind", "the first read ended, but the second gap is still owed");
  assert.equal(after(h.asked.at(-1)), "150", "so it reads again from where that read left off");
  lets.shift()({ events: [], more: false, next: 170 }); await h.tick();
  assert.equal(h.statuses.at(-1), "up");
  h.ac.abort();
});

test("Live needs the stream's own up: attaching to a shared client that's already down, or a page coming back with a gap, a whole read alone says behind or down, never Live", async () => {
  let es = null; class ES { constructor() { es = this; this.listeners = {}; } addEventListener(k, f) { this.listeners[k] = f; } close() {} }
  const win = { EventSource: ES, addEventListener(k, f) { (this.l ??= {})[k] = f; } };
  const { liveClient } = await import("../web/live.mjs");
  const keep = liveClient(win).listen(() => {});          // another place on the page already holds the stream...
  es.onerror();                                           // ...and it went down before this Live view attached
  const statuses = [], whole = { events: [], more: false, next: 100 };
  const api = async (p) => (p === "/api/live/open" ? OPEN : whole);
  const ac = new AbortController();
  await followLog({ api }, ac.signal, { win, now: () => NOW, onSteps: () => {}, onStatus: (st) => statuses.push(st) });
  assert.equal(statuses.at(-1), "down", "the shared client is down: a whole HTTP read doesn't make it Live");
  assert.ok(!statuses.includes("up"));
  // Back from the back/forward cache: the client reopens and sends a gap while it's still connecting.
  win.l.pagehide(); win.l.pageshow(); for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
  assert.notEqual(statuses.at(-1), "up", "a gap read through over HTTP, with no up from the stream: not Live");
  es.listeners.status({ data: JSON.stringify({ status: "up" }) }); for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
  assert.equal(statuses.at(-1), "up", "the stream says up and the log is read through: Live");
  ac.abort(); keep();
});

test("a page that was Live, hidden and shown again, stays non-live after a whole catch-up until the reopened stream says up", async () => {
  let es = null; class ES { constructor() { es = this; this.listeners = {}; } addEventListener(k, f) { this.listeners[k] = f; } close() {} }
  const win = { EventSource: ES, addEventListener(k, f) { (this.l ??= {})[k] = f; } };
  const statuses = [], api = async (p) => (p === "/api/live/open" ? OPEN : { events: [], more: false, next: 100 });
  const ac = new AbortController(), tick = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };
  await followLog({ api }, ac.signal, { win, now: () => NOW, onSteps: () => {}, onStatus: (st) => statuses.push(st) });
  es.listeners.status({ data: JSON.stringify({ status: "up" }) }); await tick();
  assert.equal(statuses.at(-1), "up", "Live");
  win.l.pagehide(); win.l.pageshow(); await tick();       // back/forward cache: the wire closes, then reopens with a gap
  assert.equal(statuses.at(-1), "behind", "the catch-up read the gap whole, but the reopened stream hasn't said up: not Live");
  es.listeners.status({ data: JSON.stringify({ status: "up" }) }); await tick();
  assert.equal(statuses.at(-1), "up", "the reopened stream says up: Live");
  ac.abort();
});

test("the host's own gap while the stream stays up keeps it up: Live again once the gap is read through", async () => {
  let es = null; class ES { constructor() { es = this; this.listeners = {}; } addEventListener(k, f) { this.listeners[k] = f; } close() {} }
  const statuses = [], api = async (p) => (p === "/api/live/open" ? OPEN : { events: [], more: false, next: 100 });
  const ac = new AbortController(), tick = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };
  await followLog({ api }, ac.signal, { win: { EventSource: ES }, now: () => NOW, onSteps: () => {}, onStatus: (st) => statuses.push(st) });
  es.listeners.status({ data: JSON.stringify({ status: "up" }) }); await tick();
  es.listeners.status({ data: JSON.stringify({ status: "gap" }) }); await tick();
  assert.equal(statuses.at(-1), "up");
  ac.abort();
});
