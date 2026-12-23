// How the open requests were read (loading, failed, partial or complete) reaches every reading of them: Work's views, the drawer, shared
// and standalone, and Live's header. Only a complete read may say nobody has work, an agent is free, or exactly how many are open. And the
// seen point survives a restart on a Studio whose data folder didn't exist yet (a bearer, or the network off).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { toHtml, fakeEl } from "./browser/tpl-string.mjs";
import { runLevel, agentsTpl } from "../web/places/work/live-work.mjs";
import { agentTpl, sliceTpl, sidebarPeek, sliceRef, AGENT_PEEK, SLICE_PEEK, stateWords } from "../web/places/work/live-sidebar.mjs";
import { liveMain } from "../web/places/work/live.mjs";
import { stepOf, applyLog } from "../web/live-log.mjs";
import { createHost } from "../server/host.mjs";

const NOW = Date.parse("2026-01-01T12:00:00Z"), FROM = NOW - 12 * 3_600_000;
const REJECT = Symbol("reject");
const ctx0 = { href: (v) => JSON.stringify(v) };
const text = (h) => h.replace(/<[^>]+>/g, " ").replace(/&#39;|&#x27;/g, "'").replace(/\s+/g, " ");
/** A stand-in document whose elements keep what was drawn into each (as live-calm-unread.test.mjs). */
function frame() {
  const doc = { createElement: () => mk() };
  function mk() { const e = /** @type {any} */ ({ style: {}, parentNode: null, html: "", ownerDocument: doc, querySelector: () => null, append() {}, insertBefore() {},
    replaceChildren(...kids) { for (const k of kids) k.parentNode = e; e.kids = kids; } }); e._$litPart$ = { _$AI: (v) => { e.html = toHtml(v); } }; return e; }
  return mk();
}
const answer = (open) => (open === REJECT ? Promise.reject(new Error("no answer")) : Promise.resolve(open));
const OPEN_ONE = { events: [{ type: "queue.created", qitemId: "q1", createdAt: "2026-01-01T11:00:00.000Z", sourceSession: "lead@ops", destinationSession: "maker@ops", summary: "Draft", mission: "launch", slice: "s1" },
  { type: "queue.claimed", qitemId: "q1", createdAt: "2026-01-01T11:05:00.000Z", destinationSession: "maker@ops" }] };

/** Calm Work for one open answer: every paint's read state, and the run (aborted by the caller). */
async function calm(open, { keep = false } = {}) {
  const reads = [], el = frame(), ac = new AbortController();
  const ctx = { ...ctx0, api: async (p) => (p === "/api/live/open" ? answer(open) : { ok: false, status: 404 }) };
  await runLevel(el, { r: { view: "missions" }, ctx, signal: ac.signal, head: { at: 0 }, paint: (_b, o) => reads.push(o.read), now: () => NOW, win: {} });
  if (!keep) ac.abort();
  return { reads, ac };
}

test("Work's views are told how the open requests were read: loading at the first draw, before the read, then failed, partial or complete", async () => {
  for (const [open, want] of [[null, "failed"], [REJECT, "failed"], [{ ok: false, status: 502 }, "failed"], [{ ok: false, status: 0 }, "failed"],
    [{ events: [], more: true }, "partial"], [{ events: [] }, "complete"], [OPEN_ONE, "complete"]]) {
    const { reads } = await calm(open);
    assert.equal(reads[0], "loading", `${String(open?.toString?.() ?? open)}: the first draw comes before the read`);
    assert.equal(reads.at(-1), want, JSON.stringify(open === REJECT ? "rejected" : open));
  }
  // A failed read, then a later page whose read succeeds: that page is complete (nothing stays failed).
  assert.equal((await calm({ ok: false, status: 502 })).reads.at(-1), "failed");
  assert.equal((await calm(OPEN_ONE)).reads.at(-1), "complete", "success after a failure");
});

test("the Agents view says nobody has work only from a complete read; known work stays shown, qualified", () => {
  const none = (read) => text(toHtml(agentsTpl({ requests: new Map(), r: {}, ctx: ctx0, now: NOW, read })));
  assert.match(none("complete"), /No agent has work here right now\./, "a complete empty read still says empty");
  for (const read of ["loading", "failed", "partial"]) assert.doesNotMatch(none(read), /No agent has work here right now/, read);
  assert.match(none("failed"), /couldn't read the open requests just now/); assert.match(none("partial"), /Some aren't shown/); assert.match(none("loading"), /Reading the work/);
  const requests = applyLog(OPEN_ONE.events.map((e) => stepOf(e)).filter(Boolean)).requests;
  const some = (read) => text(toHtml(agentsTpl({ requests, r: {}, ctx: ctx0, now: NOW, read })));
  for (const read of ["failed", "partial", "complete"]) assert.match(some(read), /maker/, `${read}: the agent with known work is still shown`);
  assert.match(some("partial"), /Some open requests aren't shown\./); assert.match(some("failed"), /older work may be missing/);
  assert.doesNotMatch(some("complete"), /aren't shown|may be missing/, "a complete read adds no note");
});

test("the drawer: an agent is free, or nobody has been asked for a slice, only from a complete read", () => {
  const m = (read) => ({ requests: new Map(), now: NOW, from: FROM, read, place: () => null });
  const agent = (read) => text(toHtml(agentTpl(m(read), "maker@ops", ctx0))), slice = (read) => text(toHtml(sliceTpl(m(read), sliceRef("launch", "s1"), ctx0)));
  assert.match(agent("complete"), /Free right now\./); assert.match(slice("complete"), /Nobody has been asked yet\./);
  for (const read of ["loading", "failed", "partial"]) {
    assert.doesNotMatch(agent(read), /Free right now/, `agent ${read}`); assert.doesNotMatch(slice(read), /Nobody has been asked yet/, `slice ${read}`);
  }
  assert.match(agent("failed"), /can't say whether this agent is free/); assert.match(slice("failed"), /can't say who has been asked/);
  // Known work in a partial read stays shown, with the note.
  const requests = applyLog(OPEN_ONE.events.map((e) => stepOf(e)).filter(Boolean)).requests;
  const busy = text(toHtml(agentTpl({ requests, now: NOW, from: FROM, read: "partial", place: () => null }, "maker@ops", ctx0)));
  assert.match(busy, /Draft/); assert.match(busy, /Some open requests aren't shown\./);
});

test("a caller that doesn't say how the open requests were read gets 'still reading', never empty or free", () => {
  // A future caller that forgets `read`, or passes one these views don't know, fails safe: nothing reads as no work, free or nobody asked.
  const none = (o) => text(toHtml(agentsTpl({ requests: new Map(), r: {}, ctx: ctx0, now: NOW, ...o })));
  const m = (o) => ({ requests: new Map(), now: NOW, from: FROM, place: () => null, ...o });
  const agent = (o) => text(toHtml(agentTpl(m(o), "maker@ops", ctx0))), slice = (o) => text(toHtml(sliceTpl(m(o), sliceRef("launch", "s1"), ctx0)));
  for (const o of [{}, { read: "unread-yet" }]) {
    const label = JSON.stringify(o);
    assert.match(none(o), /Reading the work/, `Agents ${label}`); assert.doesNotMatch(none(o), /No agent has work here right now/, `Agents ${label}`);
    assert.match(agent(o), /Reading the work/, `agent ${label}`); assert.doesNotMatch(agent(o), /Free right now/, `agent ${label}`);
    assert.match(slice(o), /Reading the work/, `slice ${label}`); assert.doesNotMatch(slice(o), /Nobody has been asked yet/, `slice ${label}`);
  }
});

test("the drawer, shared with a Work page and on its own: a failed open read never reads as an agent being free", async () => {
  // Shared: a Calm page whose read failed is showing, so the drawer draws its moment.
  const { ac } = await calm({ ok: false, status: 502 }, { keep: true });
  const shared = fakeEl({}), sac = new AbortController();
  await sidebarPeek(shared, { kind: AGENT_PEEK, ref: "maker@ops" }, ctx0, sac.signal, { win: {}, now: () => NOW });
  assert.doesNotMatch(text(shared.innerHTML), /Free right now/, "shared: the page's failed read"); assert.match(text(shared.innerHTML), /couldn't read the open requests/);
  sac.abort(); ac.abort();   // the page goes: no moment left
  // On its own (no page showing): the drawer reads the log itself, open snapshot included.
  for (const [open, kind, ref, free] of [[{ ok: false, status: 502 }, AGENT_PEEK, "maker@ops", /Free right now/], [REJECT, SLICE_PEEK, sliceRef("launch", "s1"), /Nobody has been asked yet/]]) {
    const el = fakeEl({}), own = new AbortController();
    const ctx = { ...ctx0, api: async (p) => (p === "/api/live/open" ? answer(open) : p.startsWith("/api/live/page") ? { events: [], next: 0, more: false } : { ok: false, status: 404 }) };
    await sidebarPeek(el, { kind, ref }, ctx, own.signal, { win: {}, now: () => NOW });
    assert.doesNotMatch(text(el.innerHTML), free, `standalone ${kind}`); assert.match(text(el.innerHTML), /couldn't read the open requests/, `standalone ${kind}`);
    own.abort();
  }
  // And a complete empty read on its own still says free (the control).
  const el = fakeEl({}), own = new AbortController();
  await sidebarPeek(el, { kind: AGENT_PEEK, ref: "maker@ops" }, { ...ctx0, api: async (p) => (p === "/api/live/open" ? { events: [] } : p.startsWith("/api/live/page") ? { events: [], next: 0, more: false } : { ok: false, status: 404 }) }, own.signal, { win: {}, now: () => NOW });
  assert.match(text(el.innerHTML), /Free right now\./); own.abort();
});

test("Live's header: the open snapshot is read fresh, and a failed or partial one never gives an exact count, whatever the history holds", async () => {
  // History (inside the window) still has one open request; an older one, asked before the window, is known only to the snapshot.
  const page = [{ seq: 41, type: "queue.created", qitemId: "q2", createdAt: "2026-01-01 11:40:00", sourceSession: "lead@ops", destinationSession: "maker@ops", summary: "Recent", mission: "launch" }];
  const run = async (open) => {
    const calls = [], el = fakeEl({}), ac = new AbortController();
    const api = async (p, init) => { calls.push([p, !!init?.fresh]); return p === "/api/live/open" ? answer(open) : p === "/api/live/seen" ? { seq: 0 } : p === "/api/live/usual" ? null
      : p.startsWith("/api/live/page") ? { events: page, next: 41, more: false } : null; };
    await liveMain(el, { api, href: (t) => JSON.stringify(t) }, ac.signal, { win: {}, now: () => NOW });
    const h = text(el.innerHTML); ac.abort(); return { h, calls };
  };
  for (const open of [{ ok: false, status: 502 }, null, REJECT]) {
    const { h, calls } = await run(open);
    assert.doesNotMatch(h, /\b\d+ open\b/, `${open === REJECT ? "rejected" : JSON.stringify(open)}: no exact count from the history alone`);
    assert.match(h, /couldn't read the open requests just now, so it can't say how many are open/);
    assert.ok(calls.some(([p, fresh]) => p === "/api/live/open" && fresh), "the snapshot is read fresh, never the page cache's last answer");
  }
  const cut = await run({ events: OPEN_ONE.events.slice(0, 1), more: true });
  assert.match(cut.h, /At least 2 open\./, "a snapshot cut short is a floor, not a count");
  const whole = await run({ events: OPEN_ONE.events.slice(0, 1) });
  assert.match(whole.h, /(?<!least )2 open\./, "a whole snapshot plus its history: exactly 2 (the control)"); assert.doesNotMatch(whole.h, /At least/);
});

test("the seen point keeps where the person left off across a restart, when the data folder didn't exist yet (a bearer, the network off)", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "seen-")); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const host = async (dataDir) => {
    const cfg = { port: 0, daemon: "http://127.0.0.1:9", bearer: "tok", network: false, workspace: "Bench", lead: "lead@team", customer: null, owner: { name: "Ada" },
      writes: false, appsRoot: null, roots: {}, origins: [], dataDir };
    const handler = await createHost(cfg, { fetchImpl: async () => new Response("{}", { status: 404 }) });
    const server = http.createServer(handler); await new Promise((r) => server.listen(0, "127.0.0.1", r)); cfg.port = server.address().port;
    const base = `http://127.0.0.1:${cfg.port}`;
    const put = async (seq) => (await fetch(base + "/api/live/seen", { method: "PUT", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ seq }) })).status;
    const get = async () => (await (await fetch(base + "/api/live/seen")).json()).seq;
    return { put, get, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
  };
  const fresh = path.join(root, "never-made", "studio-ui");
  const a = await host(fresh);
  assert.equal(await a.put(7), 200); await a.close();
  assert.ok(fs.existsSync(path.join(fresh, "live-seen.json")), "the writer made its own folder");
  assert.equal((fs.statSync(fresh).mode & 0o777), 0o700, "a private folder");
  const b = await host(fresh);
  assert.equal(await b.get(), 7, "after a restart, where the person left off"); await b.close();
  // Control: an existing folder keeps its data, and the point never moves back.
  const existing = path.join(root, "existing"); fs.mkdirSync(existing); fs.writeFileSync(path.join(existing, "live-seen.json"), JSON.stringify({ seq: 9 }));
  fs.writeFileSync(path.join(existing, "other.json"), "{}");
  const c = await host(existing);
  assert.equal(await c.get(), 9); assert.equal(await c.put(5), 200); assert.equal(await c.get(), 9, "never moves back");
  assert.equal(await c.put(12), 200); await c.close();
  assert.equal(JSON.parse(fs.readFileSync(path.join(existing, "live-seen.json"), "utf8")).seq, 12); assert.ok(fs.existsSync(path.join(existing, "other.json")), "the folder's other files are kept");
});

test("'At least' is a floor only once the log since the snapshot was read through; before that, no count (a replayed ask's close may be unread)", async () => {
  // The replay holds an ask whose close is on a page Live hasn't read: counted as open, it would make "at least" a lie.
  const page = [{ seq: 41, type: "queue.created", qitemId: "q2", createdAt: "2026-01-01 11:40:00", sourceSession: "lead@ops", destinationSession: "maker@ops", summary: "Recent", mission: "launch" }];
  const run = async (more) => {
    const el = fakeEl({}), ac = new AbortController();
    const api = async (p) => (p === "/api/live/open" ? { events: OPEN_ONE.events.slice(0, 1), more: true } : p.startsWith("/api/live/page") ? { events: page, next: 41, more } : null);
    await liveMain(el, { api, href: (t) => JSON.stringify(t) }, ac.signal, { win: {}, now: () => NOW });
    const h = text(el.innerHTML); ac.abort(); return h;
  };
  const owed = await run(true);
  assert.doesNotMatch(owed, /\b\d+ open\b/, "history not read through: no count at all"); assert.match(owed, /hasn't read all the open requests yet, so it can't say how many are open/);
  assert.match(await run(false), /At least 2 open\./, "read through: every counted request has its whole story, so it's a floor");
});

test("a denied request reads Denied in the drawer, never Done", () => {
  assert.match(stateWords({ st: "done", how: "denied", since: NOW }, NOW).text, /^Denied/);
  assert.match(stateWords({ st: "done", how: "done", since: NOW }, NOW).text, /^Done/);
  const done = applyLog([stepOf({ seq: 1, type: "queue.created", qitemId: "d", createdAt: "2026-01-01 11:00:00", sourceSession: "lead@ops", destinationSession: "maker@ops", summary: "x" }),
    stepOf({ seq: 2, type: "queue.updated", qitemId: "d", createdAt: "2026-01-01 11:05:00", fromState: "pending", toState: "denied", actorSession: "maker@ops" })].filter(Boolean)).requests.get("d");
  assert.equal(done.st, "done"); assert.match(stateWords(done, NOW).text, /^Denied/, "Core's denied close, through the log");
});

test("the feed's window is real lines: a claim followed by 250 notes (title steps, which draw nothing) still shows the claim", async () => {
  const at = (m) => new Date(Date.parse("2026-01-01T11:00:00Z") + m * 1000).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, "");
  const page = [{ seq: 1, type: "queue.created", qitemId: "q9", createdAt: at(0), sourceSession: "lead@ops", destinationSession: "maker@ops", summary: "Busy one" },
    { seq: 2, type: "queue.claimed", qitemId: "q9", createdAt: at(1), destinationSession: "maker@ops" },
    ...Array.from({ length: 250 }, (_, i) => ({ seq: 3 + i, type: "queue.updated", qitemId: "q9", createdAt: at(2 + i), fromState: "in-progress", toState: "in-progress", actorSession: "maker@ops", summary: "Busy one" }))];
  const el = fakeEl({}), ac = new AbortController();
  const api = async (p) => (p === "/api/live/open" ? { events: [] } : p.startsWith("/api/live/page") ? { events: page, next: 252, more: false } : null);
  await liveMain(el, { api, href: (t) => JSON.stringify(t) }, ac.signal, { win: {}, now: () => NOW });
  const h = text(el.innerHTML); ac.abort();
  assert.match(h, /maker claimed/, "the claim is still in the feed's 200 lines");
});

test("'At least' needs no pruned range either: a request already counted can have lost its close there", async () => {
  // A cut-short snapshot, then the catch-up page says its range was pruned (retention): it reads through, but the held request's close
  // may be among what was pruned, so "at least" would count a request Core closed.
  const page = [{ seq: 41, type: "queue.created", qitemId: "q2", createdAt: "2026-01-01 11:40:00", sourceSession: "lead@ops", destinationSession: "maker@ops", summary: "Recent", mission: "launch" }];
  const el = fakeEl({}), ac = new AbortController();
  const api = async (p) => (p === "/api/live/open" ? { events: OPEN_ONE.events.slice(0, 1), more: true } : p.startsWith("/api/live/page") ? { events: page, next: 41, more: false, pruned: true } : null);
  await liveMain(el, { api, href: (t) => JSON.stringify(t) }, ac.signal, { win: {}, now: () => NOW });
  const h = text(el.innerHTML); ac.abort();
  assert.doesNotMatch(h, /At least \d+ open/, "pruned: no floor"); assert.doesNotMatch(h, /\b\d+ open\b/, "and no count at all");
});

test("an agent whose only work is on hold reads free, with the read's note, never 'none of the open requests'", () => {
  const ev = [{ type: "queue.created", qitemId: "h1", createdAt: "2026-01-01T11:00:00.000Z", sourceSession: "lead@ops", destinationSession: "maker@ops", summary: "Parked" },
    { type: "queue.updated", qitemId: "h1", createdAt: "2026-01-01T11:05:00.000Z", fromState: "pending", toState: "blocked", actorSession: "maker@ops" }];
  const requests = applyLog(ev.map((e) => stepOf(e)).filter(Boolean)).requests;
  const h = text(toHtml(agentTpl({ requests, now: NOW, from: FROM, read: "partial", place: () => null }, "maker@ops", ctx0)));
  assert.match(h, /1 on hold/, "its held request is counted"); assert.match(h, /Free right now\./, "free, as before");
  assert.doesNotMatch(h, /None of the open requests/, "never 'none of the open requests is this agent's' beside it");
  assert.match(h, /Some open requests aren't shown\./, "the partial read's note");
});

test("the feed's window counts only lines it draws: a claim followed by 250 activity steps still shows the claim", async () => {
  const at = (m) => new Date(Date.parse("2026-01-01T11:00:00Z") + m * 1000).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, "");
  const page = [{ seq: 1, type: "queue.created", qitemId: "q9", createdAt: at(0), sourceSession: "lead@ops", destinationSession: "maker@ops", summary: "Busy one" },
    { seq: 2, type: "queue.claimed", qitemId: "q9", createdAt: at(1), destinationSession: "maker@ops" },
    ...Array.from({ length: 250 }, (_, i) => ({ seq: 3 + i, type: "agent.activity", createdAt: at(2 + i), sessionName: "maker@ops", activity: "working" }))];
  const el = fakeEl({}), ac = new AbortController();
  const api = async (p) => (p === "/api/live/open" ? { events: [] } : p.startsWith("/api/live/page") ? { events: page, next: 252, more: false } : null);
  await liveMain(el, { api, href: (t) => JSON.stringify(t) }, ac.signal, { win: {}, now: () => NOW });
  const h = text(el.innerHTML); ac.abort();
  assert.match(h, /maker claimed/, "the claim is still in the feed's 200 lines");
});
