// Studio target v2, Decisions: the kit's list and detail, who asked and who decided, what was weighed (the ask's own options, from
// its row), why, Change / Retire / Ask the asker, and Cited in; dates day first.
import test from "node:test";
import assert from "node:assert/strict";
import { toHtml, fakeEl } from "./browser/tpl-string.mjs";
import { detail, decisionsMain, WORDS } from "../web/places/work/decisions.mjs";
import { askOf } from "../server/places/lib/decisions.mjs";
import { dayWords, dayClock } from "../web/shell/times.mjs";

const NOW = new Date(2026, 11, 4, 10, 0);   // 4 Dec 2026, 10:00 local
const at = (d, h, m) => new Date(2026, 11, 4 - d, h, m).toISOString();
const dec = (o = {}) => ({ id: "decision-20261126-1620-refund-window", title: "Refund window: 14 days, then credit", decision: "14 days, then credit", reason: "", kind: "standing",
  decidedBy: { name: "Rosa" }, at: at(8, 16, 20), askedBy: null, path: [], source: { qitemId: "qitem-20261126-refunds" }, status: "active", history: [], ...o });
const ctx = (extra = {}) => ({ href: (t) => (t.work?.decision ? `/work/decision/${t.work.decision}` : t.work?.stream ? `/work/stream/${t.work.stream}` : t.work?.view ? `/work/view/${t.work.view}` : "/"),
  askAbout: () => {}, ...extra });
const view = (d, c = ctx(), mode = "view") => toHtml(detail(d, c, { mode, busy: false, note: null }, () => {}));

// ---- day first ------------------------------------------------------------------------------------------------------------------------------
test("dates read day first: Today, Yesterday, '26 Nov, 4:20 PM'; the year only when it isn't this year; never 'Nov 26'", () => {
  assert.equal(dayWords(at(0, 0, 21), NOW), "Today"); assert.equal(dayWords(at(1, 9, 5), NOW), "Yesterday");
  assert.equal(dayWords(at(8, 16, 20), NOW), "26 Nov"); assert.equal(dayWords(new Date(2025, 10, 26).toISOString(), NOW), "26 Nov 2025");
  assert.equal(dayClock(at(0, 0, 21), NOW), "Today, 12:21 AM"); assert.equal(dayClock(at(8, 16, 20), NOW), "26 Nov, 4:20 PM");
  assert.equal(dayWords("nope", NOW), ""); assert.equal(dayClock(null, NOW), "");
});

// ---- the detail -----------------------------------------------------------------------------------------------------------------------------
test("the detail: the state chip, the title, the decision and who decided; never the raw decision id", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW }); // Keep the rendering clock in the fixture year.
  const h = view(dec());
  assert.match(h, /<span class="or-chip mono ok" data-status="active">DECIDED<\/span>/);
  assert.doesNotMatch(h, /decision-20261126-1620-refund-window/, "the id is never shown");
  assert.match(h, /<h2 class="dec-title">Refund window: 14 days, then credit<\/h2>/);
  assert.match(h, /<p class="dec-body">14 days, then credit<\/p>/);
  assert.match(h, /<p class="dec-origin">Decided by Rosa · \d{1,2} [A-Z][a-z]+, \d{1,2}:\d{2} [AP]M<\/p>/, "day first");
  assert.doesNotMatch(h, /Cited in/, "no citations: no Cited in");
  assert.doesNotMatch(h, /What was weighed|Why|Ask .* about it/, "nothing the decision doesn't carry");
});

test("a network's decision says it applies to the work your network sends, and offers no other level", () => {
  const h = view(dec({ scope: { network: "net_harbor" }, reach: "network", reaches: [], names: { network: "net_harbor" } }));
  assert.match(h, /<p class="dec-origin dec-reach">Applies to: the work your network sends<\/p>/);
  assert.doesNotMatch(h, /Change where it applies|net_harbor/, "no other level, and never the network's raw id");
  const form = view(dec({ scope: { network: "net_harbor" }, reach: "network", reaches: [], names: { network: "net_harbor" } }), ctx(), "change");
  assert.match(form, /<span class="sub dec-rigreach">Applies to: the work your network sends<\/span>/);
});

test("who asked: 'Asked by <asker> · … · decided by <name>', and Ask <asker> about it opens its conversation about the source row", () => {
  let asked = null;
  const h = view(dec({ askedBy: "api-builder@studio", path: ["api-builder@studio", "studio-lead@studio"] }), ctx({ askAbout: (x) => { asked = x; } }));
  assert.match(h, /Asked by api-builder · came up through api-builder → studio-lead · decided by Rosa · /);
  assert.match(h, /<button class="or-act" type="button" data-ask-asker>Ask api-builder about it<\/button>/);
  assert.match(h, /data-ask-asker>Ask api-builder about it<\/button><button class="or-act danger" type="button">Retire it<\/button><\/div>/, "the red Retire is last on the card");
  // The button's handler is the shell's one Ask-about route, with the source row and the decision's title.
  const tpl = detail(dec({ askedBy: "api-builder@studio" }), ctx({ askAbout: (x) => { asked = x; } }), { mode: "view", busy: false, note: null }, () => {});
  const find = (v) => { if (!v || typeof v !== "object") return null; if (v._$litType$) { const k = v.strings.findIndex((s) => s.includes("data-ask-asker")); if (k >= 0) return v.values[k]; for (const x of v.values) { const f = find(x); if (f) return f; } }
    if (Array.isArray(v)) for (const x of v) { const f = find(x); if (f) return f; } return null; };
  find(tpl)();
  assert.deepEqual(asked, { item: "qitem-20261126-refunds", agent: "api-builder@studio", ref: null, title: "Refund window: 14 days, then credit" });
});

test("what was weighed: the ask's own options, the chosen one marked; a question's words only when there are several", () => {
  const one = view(dec({ weighed: [{ question: "How long?", options: [{ label: "7 days", chosen: false }, { label: "14 days, then credit", chosen: true }, { label: "30 days", chosen: false }] }] }));
  assert.match(one, /<h3 class="dec-kicker">What was weighed<\/h3>/);
  assert.match(one, /<div class="dec-opt"><b>7 days<\/b><\/div><div class="dec-opt" data-chosen=""><b>14 days, then credit<\/b><span class="dec-chosen">Chosen<\/span><\/div><div class="dec-opt"><b>30 days<\/b><\/div>/);
  assert.doesNotMatch(one, /How long\?/);
  const two = view(dec({ weighed: [{ question: "How long?", options: [{ label: "7 days", chosen: true }, { label: "30 days", chosen: false }] }, { question: "Refund how?", options: [{ label: "Card", chosen: false }, { label: "Credit", chosen: false }] }] }));
  assert.match(two, /<p class="dec-q">How long\?<\/p>.*<p class="dec-q">Refund how\?<\/p>/s);
});

test("why: the decider's own reason, quoted; Change and Retire on an active decision only; the drawer's peek has no actions", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW }); // Keep the rendering clock in the fixture year.
  const h = view(dec({ reason: "Two weeks is fair." }));
  assert.match(h, /<h3 class="dec-kicker">Why<\/h3><p>Rosa: “Two weeks is fair\.”<\/p>/);
  assert.match(h, /<button class="or-act main" type="button">Change this decision<\/button><button class="or-act danger" type="button">Retire it<\/button>/, "Retire is the red one");
  const retired = view(dec({ status: "retired", retiredBy: "Theo", retiredAt: at(1, 9, 0) }));
  assert.match(retired, /data-status="retired">RETIRED<\/span>/); assert.match(retired, /Retired by Theo · Yesterday, 9:00 AM\. Agents no longer follow it\.|Retired by Theo · \d+ [A-Z][a-z]+, 9:00 AM\./);
  assert.doesNotMatch(retired, /Change this decision|Retire it/);
  assert.doesNotMatch(view(dec({ askedBy: "api-builder@studio" }), ctx(), "peek"), /dec-actions|Change this decision|Ask api-builder/);
});

test("the workstream, when the source row names one, links to its view; one-time says so", () => {
  const h = view(dec({ workstream: "payments", kind: "one-time" }));
  assert.match(h, /<a class="dec-ws" href="\/work\/stream\/payments">payments<\/a>/);
  assert.match(h, /<span class="or-chip mono">ONE-TIME<\/span>/);
});

// ---- the page -------------------------------------------------------------------------------------------------------------------------------
async function page(id, api) {
  globalThis.document = /** @type {any} */ ({ querySelector: () => true });
  try {
    const el = fakeEl({}), ac = new AbortController();
    await decisionsMain(el, id, { ...ctx(), api, refreshSidebar() {}, go() {} }, ac.signal);
    return el.innerHTML;
  } finally { delete globalThis.document; }
}
const LIST = [dec(), dec({ id: "decision-20261203-0905-waves", title: "Three waves", at: at(1, 9, 5) }), dec({ id: "decision-20261201-1140-gift", title: "Gift cards", status: "retired", kind: "one-time" })];
const api = async (p) => p === "/api/places/decisions/" ? { ok: true, decisions: LIST, more: true } : { ok: true, decision: LIST.find((d) => p.endsWith(d.id)) ?? LIST[0] };

test("the page: the kit's list and detail; rows say who decided and the day; the open one is current; Show more stays", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW }); // Keep the rendering clock in the fixture year.
  const h = await page(null, api);
  assert.match(h, /<h1 class="v2-title">Decisions<\/h1><p class="v2-sub">What's been settled, so nobody asks twice\.<\/p>/);
  assert.match(h, /<div class="or-tabs segmented dec-filter" role="group" aria-label="Show"><button type="button" aria-pressed="false">Standing<\/button><button type="button" aria-pressed="false">One-time<\/button><button type="button" aria-pressed="true">All<\/button><\/div>/);
  assert.match(h, /<div class="or-split dec-split">/, "no decision in the address: on a phone the list shows first");
  assert.match(h, /<a href="\/work\/decision\/decision-20261126-1620-refund-window" aria-current="page" data-status="active">\s*<span class="or-split-title">Refund window: 14 days, then credit<\/span><span class="or-split-meta">Decided by Rosa · \d{1,2} [A-Z][a-z]+<\/span><\/a>/);
  assert.match(h, /<span class="or-split-meta">Decided by Rosa · (Yesterday|\d{1,2} [A-Z][a-z]+)<\/span>/);
  assert.match(h, /<span class="or-split-meta">RETIRED · Decided by Rosa · /);
  assert.match(h, /<button class="dec-more" type="button">Show more decisions<\/button>/);
  assert.match(h, /<article class="or-split-detail dec-detail" aria-live="polite"><a class="or-link v2-phone-only dec-back" href="\/work\/view\/decisions">‹ Decisions<\/a>/);
  assert.doesNotMatch(h, /cited|CITED/i);
  // Opened by its address: on a phone the detail shows alone (data-open), with the way back above.
  assert.match(await page("decision-20261203-0905-waves", api), /<div class="or-split dec-split" data-open="">/);
});

test("an empty or unreadable list says so in the board's frame", async () => {
  assert.match(await page(null, async () => ({ ok: true, decisions: [] })), new RegExp(`<p class="dec-none dec-empty">${WORDS.empty.replace(/[.]/g, "\\.")}</p>`));
  assert.match(await page(null, async () => ({ ok: false })), /Decisions can't be read right now\./);
});

// ---- the server: what was weighed comes from the source row ----------------------------------------------------------------------------------
test("askOf reads the source row once: each question's options with the person's choice, and the row's workstream", async () => {
  const reads = [];
  const row = { qitemId: "qitem-20261126-refunds", tags: ["workstream:payments", "project:booking"], humanAnswers: { q1: "b" },
    humanQuestions: [{ id: "q1", question: "How long?", options: [{ id: "a", label: "7 days" }, { id: "b", label: "14 days" }] }] };
  const daemon = async (p) => { reads.push(p); return { status: 200, body: row }; };
  assert.deepEqual(await askOf(daemon, dec()), { weighed: [{ question: "How long?", options: [{ label: "7 days", chosen: false }, { label: "14 days", chosen: true }] }], workstream: "payments" });
  assert.deepEqual(reads, ["/api/queue/qitem-20261126-refunds"]);
});

test("askOf says nothing it can't read: no source, a missing row, an ask with malformed options, a bad workstream tag", async () => {
  const none = async () => { throw new Error("not read"); };
  assert.deepEqual(await askOf(none, dec({ source: null })), {});
  assert.deepEqual(await askOf(async () => ({ status: 404, body: null }), dec()), {});
  assert.deepEqual(await askOf(async () => ({ status: 200, body: { humanQuestions: [{ id: "q1", question: "x", options: [{ id: "a", label: "only one" }] }], tags: ["workstream:bad tag!"] } }), dec()), {});
});

// Cited in: where agents acted on the decision, newest first, each with its own sentence, who and when, and the work it was cited on.
test("Cited in: each citing agent's sentence, its short name and day, and a link to the work; newest first; the rest counted; an unread list said so", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 11, 6, 10) }); // Calendar dates, beyond Yesterday, in the fixture year.
  const c = ctx({ href: (t) => (t.work?.item ? `/work/item/${t.work.item}` : "/") });
  const h = view(dec({ cited: 3, citedMore: 1, citedIn: [
    { agent: "harbor@shop", at: at(2, 9, 0), qitemId: "qitem-20261202090000-aaaaaaaa", sentence: "Switched refunds to 14 days, per Refund window: 14 days, then credit." },
    { agent: "quill@shop", at: at(1, 9, 0), qitemId: "qitem-20261203090000-bbbbbbbb", sentence: null }] }), c);
  assert.match(h, /<h3 class="dec-kicker">Cited in<\/h3>/);
  const said = [...h.matchAll(/<p class="dec-cite-said">([^<]*)<\/p>/g)].map((m) => m[1]);
  assert.deepEqual(said, ["Cited on this work.", "Switched refunds to 14 days, per Refund window: 14 days, then credit."], "newest first; a citation no sentence names reads plainly");
  assert.match(h, /quill · \d{1,2} [A-Z][a-z]+, 9:00 AM · <a class="or-link" href="\/work\/item\/qitem-20261203090000-bbbbbbbb">Open the work<\/a>/, "who, the day (day first) and the work");
  assert.doesNotMatch(h, /harbor@shop/, "agents by their short name");
  assert.match(h, /and 1 earlier citation/);
  const unread = view(dec({ citedIn: [], citedUnknown: true }), c);
  assert.match(unread, /Cited in[\s\S]*Where agents cited it couldn(&#x27;|')t be read just now\./);
});
