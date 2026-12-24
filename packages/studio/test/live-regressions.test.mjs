import test from "node:test";
import assert from "node:assert/strict";
import { fakeEl } from "./browser/tpl-string.mjs";
import { liveMain, worthALook } from "../web/places/work/live.mjs";
import { toHtml } from "./browser/tpl-string.mjs";
import { applyLog, mergeSteps } from "../web/live-log.mjs";

const NOW = Date.parse("2026-12-20T10:00:00Z");
const ask = { seq: 10, type: "queue.created", qitemId: "q1", createdAt: new Date(NOW - 60_000).toISOString(), sourceSession: "plan-lead@demo", destinationSession: "build-one@demo", summary: "Draw the garden", mission: "garden", slice: "path" };
async function page(t, { tab = "feed", opening = [], history = [], read = null } = {}) {
  let es;
  class ES { constructor() { es = this; this.listeners = {}; } addEventListener(k, f) { this.listeners[k] = f; } close() {} }
  const seen = [], el = fakeEl({}), ac = new AbortController();
  const ctx = { href: (v) => v.item ? `/work/item/${v.item}` : `/work/view/${v.work?.view}`, api: async (p, o) => {
    if (p === "/api/live/open") return { events: opening };
    if (p === "/api/live/seen") { if (o?.method === "PUT") seen.push(o.body.seq); return { seq: 0 }; }
    if (p === "/api/live/usual") return { agents: [] };
    return read ? read(p) : { events: history, next: history.at(-1)?.seq ?? 0, more: false };
  } };
  await liveMain(el, ctx, ac.signal, { win: { EventSource: ES }, now: () => NOW, tab });
  t.after(() => ac.abort());
  return { el, seen, send: (events) => es.listeners.batch({ data: JSON.stringify(events) }), status: (status) => es.listeners.status({ data: JSON.stringify({ status }) }) };
}

test("opening snapshot and history render one ask, and replaying a persisted event adds nothing", async (t) => {
  const p = await page(t, { opening: [{ ...ask, seq: 0 }], history: [ask] });
  assert.equal((p.el.innerHTML.match(/asked/g) ?? []).length, 1);
  p.send([ask]);
  assert.equal((p.el.innerHTML.match(/asked/g) ?? []).length, 1);
});

test("a request finishing stays in its lane for the hold before the lane frees (the log's rule, whatever board draws it)", async () => {
  const { stepOf: st, applyLog: apply } = await import("../web/live-log.mjs");
  const done = st({ seq: 11, type: "queue.updated", qitemId: "q1", createdAt: new Date(NOW).toISOString(), fromState: "in-progress", toState: "done", actorSession: ask.destinationSession });
  const steps = [st(ask), done].filter(Boolean);
  assert.equal(apply(steps, NOW + 1000, { doneHoldMs: 4000 }).rows.get(ask.mission ?? "")?.[0], "q1", "held in its lane");
  assert.equal(apply(steps, NOW + 5000, { doneHoldMs: 4000 }).rows.get(ask.mission ?? "")?.[0], null, "then the lane frees");
});

test("a chat message appears in the Feed without copying its body or creating a request card", async (t) => {
  const p = await page(t);
  p.send([{ seq: 12, type: "chat.message", createdAt: new Date(NOW).toISOString(), rigId: "demo", messageId: "m1", sender: "build-one@demo", kind: "text", body: "PRIVATE BODY MUST NOT APPEAR" }]);
  assert.match(p.el.innerHTML, /build-one.*message/);
  assert.doesNotMatch(p.el.innerHTML, /PRIVATE BODY/);
  assert.doesNotMatch(p.el.innerHTML, /work\/item\/undefined/);
});

test("Done holds its lane for four seconds and a new card never changes its lane when that hold expires", () => {
  const steps = [{ id: "a", k: "ask", t: 0 }, { id: "a", k: "done", t: 1000 }, { id: "b", k: "ask", t: 2000 }];
  const mid = applyLog(steps, 3000, { doneHoldMs: 4000 });
  assert.deepEqual(mid.rows.get(""), ["a", "b"]);
  assert.deepEqual(applyLog(steps, 5000, { doneHoldMs: 4000 }).rows.get(""), [null, "b"]);
});

test("snapshot merging preserves distinct repeated claims while removing replay duplicates", () => {
  const a = { seq: 1, id: "q", k: "claim", t: 1000 };
  const b = { seq: 2, id: "q", k: "claim", t: 3000 };
  assert.deepEqual(mergeSteps([{ ...b, seq: 0 }], [a, b], [b]), [a, b]);
});

test("catch-up reads every page even if a newer SSE event arrives during the first page", async (t) => {
  let release, firstRead;
  const started = new Promise((r) => { firstRead = r; });
  const event = (seq) => ({ ...ask, seq, qitemId: `q${seq}`, summary: `Request ${seq}` });
  const paths = [];
  const p = await page(t, { read: async (path) => {
    paths.push(path);
    if (path.includes("since=")) return { events: [ask], next: 10, more: false };
    if (path.includes("after=10&")) { firstRead(); return new Promise((r) => { release = r; }); }
    assert.match(path, /after=11&/, "the page cursor must not jump to the newer stream seq");
    return { events: [event(12), event(13)], next: 13, more: false };
  } });
  p.status("gap"); await started;
  p.send([event(13)]);
  release({ events: [event(11)], next: 11, more: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.match(p.el.innerHTML, /Request 12/);
  assert.equal((p.el.innerHTML.match(/Request 13/g) ?? []).length, 1);
  assert.equal(paths.filter((p) => p.includes("after=")).length, 2);
});

test("a bounded history or failed read is visibly incomplete even after the stream reconnects", async (t) => {
  const p = await page(t, { read: async () => ({ events: [], next: 10, more: true }) });
  assert.match(p.el.innerHTML, /view may be incomplete/);
  p.status("up"); await new Promise((r) => setTimeout(r, 20));
  assert.match(p.el.innerHTML, /view may be incomplete/);
});

test("a second gap during a pending page continues from that page, not the newer stream cursor", async (t) => {
  let release, started;
  const waiting = new Promise((r) => { started = r; });
  const event = (seq) => ({ ...ask, seq, qitemId: `q${seq}`, summary: `Gap request ${seq}` });
  const p = await page(t, { read: async (path) => {
    if (path.includes("since=")) return { events: [ask], next: 10, more: false };
    if (path.includes("after=10&")) { started(); return new Promise((r) => { release = r; }); }
    assert.match(path, /after=11&/);
    return { events: [event(12), event(13)], next: 13, more: false };
  } });
  p.status("gap"); await waiting;
  p.status("gap"); p.send([event(13)]);
  release({ events: [event(11)], next: 11, more: false });
  await new Promise((r) => setTimeout(r, 20));
  assert.match(p.el.innerHTML, /Gap request 12/);
  assert.equal((p.el.innerHTML.match(/Gap request 13/g) ?? []).length, 1);
});

test("Worth a look makes no stuck judgement of its own: a long claimed request isn't called quiet or late; Core's pickup decides, on Work", () => {
  const r = { id: "q", title: "Planting", to: "build-one@demo", st: "claim", since: NOW - 30 * 60_000, backs: 0 };
  const state = { requests: new Map([[r.id, r]]) };
  const usual = { agents: [{ agent: r.to, finishMs: 60_000 }], teams: [] };
  assert.deepEqual(worthALook(state, NOW, usual, []), []);
  assert.deepEqual(worthALook(state, NOW, usual, [{ k: "message", from: r.to, t: NOW - 1000 }]), []);
});

test("the Live page says no team is quieter than usual while its recent history is incomplete, and does once it was read whole", async (t) => {
  const old = { seq: 0, type: "queue.created", qitemId: "q9", createdAt: new Date(NOW - 5 * 3_600_000).toISOString(), sourceSession: "plan-lead@demo", destinationSession: "build-one@demo", summary: "Old work", mission: "garden", opening: true };
  const claimed = { seq: 0, type: "queue.claimed", qitemId: "q9", createdAt: new Date(NOW - 4 * 3_600_000).toISOString(), destinationSession: "build-one@demo", opening: true };
  const run = async (pageRead) => {
    let es; class ES { constructor() { es = this; this.listeners = {}; } addEventListener(k, f) { this.listeners[k] = f; } close() {} }
    const el = fakeEl({}), ac = new AbortController(); t.after(() => ac.abort());
    const api = async (p) => p === "/api/live/open" ? { events: [old, claimed] } : p === "/api/live/seen" ? { seq: 0 }
      : p === "/api/live/usual" ? { agents: [], teams: [{ team: "demo", perHour: Array(24).fill(10) }], truncated: false } : p.startsWith("/api/live/page") ? pageRead(p) : { ok: true };
    await liveMain(el, { href: () => "/", api }, ac.signal, { win: { EventSource: ES }, now: () => NOW });
    es.listeners.status({ data: JSON.stringify({ status: "up" }) }); await new Promise((r) => setTimeout(r, 0));
    return el.innerHTML;
  };
  const failed = await run(() => null);
  assert.doesNotMatch(failed, /quieter than usual/, "the history page failed: the last hour isn't known, so no zero-step comparison");
  assert.match(failed, /Behind live\. 1 open\./, "and the page says it's behind live");
  const whole = await run(() => ({ events: [], next: 0, more: false }));
  assert.match(whole, /The demo team is quieter than usual: 0 steps in the last hour, usually 10/, "read whole and truly quiet: said");
  assert.doesNotMatch(whole, /Behind live/);
});

test("the Live feed says Behind live for a pruned opening page or a missing snapshot, and stops saying it once a catch-up reads the gap through", async (t) => {
  const run = async (openBody, pageRead) => {
    let es; class ES { constructor() { es = this; this.listeners = {}; } addEventListener(k, f) { this.listeners[k] = f; } close() {} }
    const el = fakeEl({}), ac = new AbortController(); t.after(() => ac.abort());
    const api = async (p) => p === "/api/live/open" ? openBody : p === "/api/live/seen" ? { seq: 0 } : p === "/api/live/usual" ? { agents: [], teams: [] } : p.startsWith("/api/live/page") ? pageRead(p) : { ok: true };
    await liveMain(el, { href: () => "/", api }, ac.signal, { win: { EventSource: ES }, now: () => NOW });
    const tick = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };
    return { el, tick, status: (st) => es.listeners.status({ data: JSON.stringify({ status: st }) }) };
  };
  const pruned = await run({ events: [] }, () => ({ events: [], next: 10, more: false, pruned: true }));
  pruned.status("up"); await pruned.tick();
  assert.match(pruned.el.innerHTML, /Behind live\./, "a pruned opening page, with the stream up: still behind");
  const noSnapshot = await run(null, () => ({ events: [ask], next: 10, more: false }));
  noSnapshot.status("up"); await noSnapshot.tick();
  assert.match(noSnapshot.el.innerHTML, /Behind live\./, "no open snapshot, readable history, the stream up: behind, not unreadable");
  assert.doesNotMatch(noSnapshot.el.innerHTML, /can't show its work/);
  let failing = false;
  const recover = await run({ events: [] }, (p) => (p.includes("after=") && failing ? null : { events: [], next: 10, more: false }));
  assert.match(recover.el.innerHTML, /Behind live\./, "read whole, but the stream hasn't said up yet");
  recover.status("up"); await recover.tick();
  assert.doesNotMatch(recover.el.innerHTML, /Behind live/, "the stream is up and the log read through");
  failing = true;
  recover.status("gap"); await recover.tick();
  assert.match(recover.el.innerHTML, /Behind live\./, "a catch-up page failed");
  failing = false; recover.status("up"); await recover.tick();
  assert.doesNotMatch(recover.el.innerHTML, /Behind live/, "the next catch-up read the gap through: live again on the same page");
});

test("the Live feed needs the stream's own up: attached to a shared client that's already down it says so, and a gap read over HTTP doesn't make it current", async (t) => {
  let es = null; class ES { constructor() { es = this; this.listeners = {}; } addEventListener(k, f) { this.listeners[k] = f; } close() {} }
  const win = { EventSource: ES, addEventListener(k, f) { (this.l ??= {})[k] = f; } };
  const { liveClient } = await import("../web/live.mjs");
  const keep = liveClient(win).listen(() => {}); es.onerror();          // the page's shared stream is already down
  const el = fakeEl({}), ac = new AbortController(); t.after(() => { ac.abort(); keep(); });
  const api = async (p) => p === "/api/live/open" ? { events: [] } : p === "/api/live/seen" ? { seq: 0 } : p === "/api/live/usual" ? { agents: [], teams: [] } : p.startsWith("/api/live/page") ? { events: [], next: 10, more: false } : { ok: true };
  await liveMain(el, { href: () => "/", api }, ac.signal, { win, now: () => NOW });
  assert.match(el.innerHTML, /Not live right now/, "down, as the shared client is");
  win.l.pagehide(); win.l.pageshow(); for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
  assert.doesNotMatch(el.innerHTML, /<p class="q">0 open\.<\/p>/, "a gap read through with no up from the stream: not shown as current");
  es.listeners.status({ data: JSON.stringify({ status: "up" }) }); for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
  assert.match(el.innerHTML, /<p class="q">0 open\.<\/p>/, "up, and read through: current");
});

test("the Live feed that was current, hidden and shown again, isn't current after a whole catch-up until the reopened stream says up", async (t) => {
  let es = null; class ES { constructor() { es = this; this.listeners = {}; } addEventListener(k, f) { this.listeners[k] = f; } close() {} }
  const win = { EventSource: ES, addEventListener(k, f) { (this.l ??= {})[k] = f; } };
  const el = fakeEl({}), ac = new AbortController(); t.after(() => ac.abort());
  const api = async (p) => p === "/api/live/open" ? { events: [] } : p === "/api/live/seen" ? { seq: 0 } : p === "/api/live/usual" ? { agents: [], teams: [] } : p.startsWith("/api/live/page") ? { events: [], next: 10, more: false } : { ok: true };
  await liveMain(el, { href: () => "/", api }, ac.signal, { win, now: () => NOW });
  const tick = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };
  es.listeners.status({ data: JSON.stringify({ status: "up" }) }); await tick();
  assert.match(el.innerHTML, /<p class="q">0 open\.<\/p>/, "current");
  win.l.pagehide(); win.l.pageshow(); await tick();
  assert.match(el.innerHTML, /Behind live\. 0 open\./, "reopened, the gap read whole, no up yet: behind");
  es.listeners.status({ data: JSON.stringify({ status: "up" }) }); await tick();
  assert.match(el.innerHTML, /<p class="q">0 open\.<\/p>/, "up again: current");
});

// Two agents with one short name in different teams (here one on another machine) read apart in the feed, by the drawer's own rule:
// the rig is added only where two share a name.
test("the Live feed names two agents who share a short name apart, by their team", async (t) => {
  const two = [{ ...ask, seq: 11, qitemId: "q2", sourceSession: "builder1@lab@host-1a2b3c4d", destinationSession: "plan-lead@demo", summary: "Check the lab page" },
    { ...ask, seq: 12, qitemId: "q3", sourceSession: "builder1@demo", destinationSession: "plan-lead@demo", summary: "Check the demo page" }];
  const p = await page(t, { history: two });
  const h = p.el.innerHTML.replace(/<!--[^>]*-->/g, "");
  assert.match(h, /builder1 · lab<\/b> asked/); assert.match(h, /builder1 · demo<\/b> asked/);
  assert.match(h, /<b>plan-lead<\/b>/, "a name no one shares stays short");
});

// After the stream comes back, Core's stuck judgement is read again at once (it may have failed while the daemon was down), not up to a
// minute later: until then the page would say Live with nothing about stuck.
test("when the stream comes back up, the page reads Core's stuck judgement again at once", async (t) => {
  let stuckReads = 0;
  const p = await page(t, { read: (path) => { if (path === "/api/live/stuck") { stuckReads++; return { stuck: {}, at: new Date(NOW).toISOString(), more: false }; } return { events: [], next: 0, more: false }; } });
  await new Promise((r) => setTimeout(r, 20));
  const before = stuckReads;
  p.status("down"); p.status("up");
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(before >= 1, "read when the page opened");
  assert.equal(stuckReads, before + 1, "read again when the stream came back, not a minute later");
});
