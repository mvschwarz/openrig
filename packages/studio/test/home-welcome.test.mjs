// Home's Welcome after the first post: Home opens on the Press, the Welcome heads Home's list, and its address shows it without the
// Press's before-first line. Before the first post it's what Home opens on (say-hello.test.mjs, press-first-due.test.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import home, { parseRoute, routeHref, spineTpl, welcomeTpl, latestFront, WWORDS } from "../web/places/home/index.mjs";
import { fakeEl, toHtml } from "./browser/tpl-string.mjs";

const LEAD = "dev-build@starter";
const ctxOf = (press) => ({ lead: LEAD, workspace: "W", api: async (u) => (String(u).startsWith("/api/places/home/press") ? press : String(u) === "/api/studio/agents" ? { agents: [{ id: LEAD, name: "Dev Build" }] } : {}),
  href: (t) => (t.agent ? `/agents/${t.agent}?tab=${t.tab}` : "/"), go() {}, live() {}, store: { get: () => null, set() {} } });
const drawMain = async (press, route = {}) => { const el = fakeEl({ innerHTML: "", addEventListener() {}, querySelector: () => null }); await home.main(el, route, ctxOf(press), new AbortController().signal); return el.innerHTML; };

test("the Welcome's address round-trips, on Home's own path only", () => {
  assert.deepEqual(parseRoute([], { welcome: "1" }), { welcome: true });
  assert.equal(routeHref({ welcome: true }), "?welcome=1");
  assert.equal(parseRoute(["2026-01-05"], { welcome: "1" }).welcome, undefined, "a day's address isn't the Welcome");
});

test("after the first post, the Welcome opens from Home's list without the Press's before-first line; the spine always leads with it", async () => {
  const press = { ok: true, empty: false, groups: [], today: "2026-01-05", opening: null };
  const w = await drawMain(press, { welcome: true });
  assert.match(w, /<h2>Welcome to your Studio<\/h2>/);
  assert.match(w, /data-welcome-talk>Talk to Dev Build →<\/a>/);
  assert.doesNotMatch(w, /land here by day|first post comes|The Press is off/, "the Press's before-first line is only for an empty Press");
  assert.doesNotMatch(await drawMain(press, {}), /Welcome to your Studio/, "with a post, Home opens on the Press, not the Welcome");
  const spine = toHtml(spineTpl(press, {}, ctxOf(press), new Map()));
  assert.match(spine, new RegExp(`href="/home\\?welcome=1"[^>]*>.*${WWORDS.row}`));
  assert.doesNotMatch(spine, /href="\/home\?welcome=1" aria-current="page"/, "on the Press, the Welcome isn't the current row");
  const onWelcome = toHtml(spineTpl(press, { welcome: true }, ctxOf(press), new Map()));
  assert.match(onWelcome, /href="\/home\?welcome=1" aria-current="page"/);
  const empty = toHtml(spineTpl({ ok: true, empty: true, groups: [] }, {}, ctxOf(press), new Map()));
  assert.match(empty, /href="\/home\?welcome=1" aria-current="page"/, "an empty Press opens on the Welcome, so it's the current row");
});

test("the Welcome in the Press's look: what Studio is, today's front page when there is one, the one way to start, the places as cards", async () => {
  const front = { title: "Checkout is two steps now", link: "/home/2026-01-05/front-page" };
  const press = { ok: true, empty: false, today: "2026-01-05", opening: null, groups: [{ days: [{ date: "2026-01-05", day: { front } }, { date: "2026-01-04", day: { front: { title: "Older", link: "/home/2026-01-04/front-page" } } }] }] };
  assert.deepEqual(latestFront(press), front, "the newest front page");
  assert.equal(latestFront({ groups: [{ days: [{ date: "2026-01-05", day: { front: null } }] }] }), null);
  const w = await drawMain(press, { welcome: true });
  assert.match(w, /<p class="press-welcome-intro">Your team of agents works here\./);
  assert.match(w, /<a class="press-welcome-today" href="\/home\/2026-01-05\/front-page" data-welcome-today><span class="press-welcome-k">Today(?:&#39;|')s front page<\/span><b>Checkout is two steps now<\/b><\/a>/);
  for (const [, name, , where] of WWORDS.cards) assert.match(w, new RegExp(`data-welcome-place="${where}"><span class="press-welcome-ic" aria-hidden="true"><svg[^]*?</span><b>${name}</b>`), name);
  assert.match(w, /<li class="press-welcome-press">[^]*<b>The Press<\/b>/);
  assert.doesNotMatch(await drawMain({ ...press, groups: [] }, { welcome: true }), /data-welcome-today/, "no front page yet: no card for it");
  const none = toHtml(welcomeTpl({ lead: "", leadName: "", under: "", ctx: ctxOf(press) }));
  assert.match(none, /<p class="press-welcome-line">No agent is set as this team(?:&#39;|')s lead yet\./);
  assert.match(none, /<a class="or-btn" href="\/agents" data-welcome-agents>Open your agents →<\/a>/);
  assert.doesNotMatch(none, /data-welcome-talk|data-welcome-ask/);
});


test("Today's front page never names another day's page when the owner day has none", async () => {
  const today = '2026-12-19', front = date => ({ title: 'Front '+date, link: '/home/'+date+'/front-page' });
  const press = { ok: true, empty: false, today, groups: [{ days: [{ date: '2026-12-20', day: { front: front('2026-12-20') } }, { date: '2026-12-18', day: { front: front('2026-12-18') } }] }] };
  assert.equal(latestFront(press), null);
  assert.doesNotMatch(await drawMain(press, { welcome: true }), /data-welcome-today/);
  press.groups[0].days.push({ date: today, day: { front: front(today) } });
  assert.deepEqual(latestFront(press), front(today));
  assert.match(await drawMain(press, { welcome: true }), /href="\/home\/2026-12-19\/front-page" data-welcome-today/);
});
