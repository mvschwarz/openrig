// An old Press page's ask opens live at any age. GET /api/places/needs/find?ref= finds this person's own ask by
// its ref (Core's ref: tag, else the interim map) or qitem id, past Decided's newest-50-in-14-days window: Answered as Decided shows it,
// closed without an answer with its day, still open as "open" (the views hold it), anything else not found. Invented daemon.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handle as needs } from "../server/places/needs.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";
import { idForRef } from "../server/places/lib/items.mjs";
import { findRef, NWORDS, SEVERAL } from "../web/places/needs/filters.mjs";

const dirs = [];
test.afterEach(() => { _closeStores(); _resetAgents(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const OLD = "qitem-20261001000000-aaaaaaaa", CLOSED = "qitem-20261002000000-bbbbbbbb", OPEN = "qitem-20261203000000-cccccccc", SAMS = "qitem-20261003000000-dddddddd";
const row = (qitemId, extra) => ({ qitemId, summary: "Gift cards: refundable?", state: "pending", destinationSession: "maya@external", sourceSession: "pay-lead@team",
  tags: [], tsUpdated: "2026-10-01T00:00:00Z", decisionRevision: "r1", humanIntent: "decision", ...extra });
function fake() {
  const rows = new Map([
    // Answered two months ago: far outside Decided's window.
    [OLD, row(OLD, { state: "done", tags: ["ref:GEN-0003"], tsUpdated: "2026-10-01T09:00:00Z", answers: [{ text: "Yes, within 30 days", by: "maya@external", at: "2026-10-01T09:00:00Z" }] })],
    [CLOSED, row(CLOSED, { state: "done", tags: ["ref:PAY-0012"], tsUpdated: "2026-12-06T10:00:00Z" })],
    [OPEN, row(OPEN, { tags: ["ref:PAY-0146"] })],
    [SAMS, row(SAMS, { state: "done", destinationSession: "sam@external", tags: ["ref:GEN-0009"], answers: [{ text: "No", by: "sam@external", at: "2026-10-03T00:00:00Z" }] })],
  ]);
  const reads = [];
  const d = async (p) => {
    const u = new URL(p, "http://d"); reads.push(u.pathname + u.search);
    if (u.pathname === "/api/team-operations/capabilities") return { status: 200, body: { capabilities: { "needs-me.read": "supported" } } };
    if (u.pathname === "/api/queue/list") {
      const tag = u.searchParams.get("tag");
      return { status: 200, body: [...rows.values()].filter((r) => !tag || r.tags.includes(tag)) };
    }
    const m = u.pathname.match(/^\/api\/queue\/([^/]+)$/);
    if (m) { const r = rows.get(decodeURIComponent(m[1])); return r ? { status: 200, body: r } : { status: 404, body: null }; }
    return { status: 404, body: null };
  };
  d.post = async () => ({ status: 404, body: null });
  return { d, rows, reads };
}
const cfgOf = () => { const x = fs.mkdtempSync(path.join(os.tmpdir(), "needs-find-")); dirs.push(x); return { daemon: `http://f-${path.basename(x)}`, dataDir: path.join(x, "data"), daemonId: "d-find", roots: { work: x } }; };
async function find(d, cfg, ref) {
  const r = {};
  await needs({ method: "GET", url: `http://x/api/places/needs/find?ref=${encodeURIComponent(ref)}` }, {}, { path: "find", viewer: { owner: true, entityId: "maya" }, daemon: d, cfg,
    json: (_r, c, b) => { r.code = c; r.body = b; return true; }, readBody: async () => "{}" });
  return r.body;
}

test("an ask answered two months ago opens live by its ref: Answered, with who and what, as Decided shows it", async () => {
  const { d } = fake(), cfg = cfgOf();
  const b = await find(d, cfg, "GEN-0003");
  assert.equal(b.found, true);
  assert.equal(b.item.id, OLD);
  assert.equal(b.item.layer, "decided");
  assert.equal(b.item.readOnly, true);
  assert.equal(b.item.ask.recorded.text, "Yes, within 30 days");
  // As a person types it, and by its qitem id: the same card.
  assert.equal((await find(d, cfg, "gen-3")).item?.id, OLD);
  assert.equal((await find(d, cfg, "#GEN-0003")).item?.id, OLD);
  assert.equal((await find(d, cfg, OLD)).item?.id, OLD);
});

test("an ask closed without an answer says when; a still-open one is open (the views hold it); unknown is not found; someone else's is found, labelled for them", async () => {
  const { d } = fake(), cfg = cfgOf();
  assert.deepEqual(await find(d, cfg, "PAY-0012"), { found: true, closed: { at: "2026-12-06T10:00:00Z", state: "done" } });
  assert.deepEqual(await find(d, cfg, "PAY-0146"), { found: true, open: true, id: OPEN });
  assert.deepEqual(await find(d, cfg, "GEN-0404"), { found: false });
  const sams = await find(d, cfg, "GEN-0009");
  assert.equal(sams.found, true, "another person's ask is found by its ref: no walls inside");
  assert.equal(sams.item.id, SAMS); assert.equal(sams.item.for?.id, "sam", "and says whose it is"); assert.equal(sams.item.ask.recorded.text, "No");
  assert.deepEqual(await find(d, cfg, "not a ref"), { found: false });
});

test("idForRef: Core's ref: tag, the one source; two matches are ambiguous, never a guess", async () => {
  const { d, rows } = fake();
  assert.deepEqual(await idForRef(d, "GEN-0003"), { id: OLD });
  rows.set("qitem-20261004000000-eeeeeeee", row("qitem-20261004000000-eeeeeeee", { tags: ["ref:GEN-0003"] }));
  assert.deepEqual(await idForRef(d, "GEN-0003"), { ambiguous: true });
  assert.equal(await idForRef(d, "GEN-0777"), null, "no row carries it");
  assert.equal(await idForRef(d, "nope"), null);
});

test("the page's words and matching: a qitem id finds its card; a closed item says its day, never 'on Today'", () => {
  const items = [{ id: OPEN, reference: { ref: "PAY-0146" } }];
  assert.equal(findRef(items, OPEN)?.id, OPEN);
  assert.equal(findRef(items, "qitem-20260101000000-zzzzzzzz"), null);
  assert.equal(NWORDS.closedOn("6 Dec"), "This item was closed on 6 Dec.");
  assert.equal(NWORDS.closedOn("Today"), "This item was closed today.");
  assert.equal(NWORDS.closedOn(""), "This item was closed.");
});

test("/needs/<ref> and /needs/<qitem id> open the card the way ?ref= does; nothing else nests under /needs", async () => {
  const place = (await import("../web/places/needs/index.mjs")).default;
  assert.equal(place.parse(["GEN-0003"], {}).ref, "GEN-0003");
  assert.equal(place.parse([OLD], {}).ref, OLD);
  assert.equal(place.parse([], { ref: "PAY-0146" }).ref, "PAY-0146");
  assert.equal(place.parse(["drafts"], {}), null);
  assert.equal(place.parse(["GEN-0003", "x"], {}), null);
});

// The page's own main(), driven as its probe does (findpoll, findopen).
import { fakeEl } from "./browser/tpl-string.mjs";
const answeredOld = { id: OLD, title: "Gift cards: refundable?", revision: "r1", open: false, layer: "decided", readOnly: true,
  assignee: { kind: "you", address: "maya@external" }, from: { kind: "agent", name: "lead", address: "lead@team" },
  reference: { ref: "GEN-0003" }, ask: { intent: "decision", detail: "Refundable?", questions: [], recorded: { text: "Yes, within 30 days", by: { kind: "you" } } } };
const emptyView = (layer, items = []) => ({ known: true, viewKey: "maya", layer, items, counts: { current: items.length }, workstreams: [], unregistered: [], none: 0, canWrite: true, canAnswer: true, layersKnown: true });
async function drive(t, ref, find, { current = [] } = {}) {
  globalThis.document = { querySelector: () => ({}), visibilityState: "visible", addEventListener() {} };
  globalThis.location = { pathname: "/needs", search: `?ref=${ref}` };
  globalThis.CSS = { escape: (s) => s };
  try { t.mock.timers.enable({ apis: ["setTimeout"] }); } catch { /* already on for this test */ }
  const calls = [], gone = [];
  const ctx = {
    async api(url) { calls.push(url);
      if (url.startsWith("/api/places/needs/find")) return typeof find === "function" ? find() : find;
      if (url.startsWith("/api/places/needs/items")) { const l = new URL(url, "http://x").searchParams.get("layer") || "current"; return emptyView(l, l === "current" ? current : []); }
      return { ok: false }; },
    href: (x) => `/needs?${new URLSearchParams(Object.entries(x.needs ?? {}).filter(([, v]) => v)).toString()}`, badge() {}, go(u) { gone.push(u); }, store: { get: () => null, set() {} },
  };
  const el = fakeEl({ innerHTML: "", contains: () => true, querySelector: () => null, addEventListener() {}, closest: () => null });
  const ac = new AbortController(); t.after(() => ac.abort());
  const place = (await import("../web/places/needs/index.mjs")).default;
  await place.main(el, place.parse([], { ref }), ctx, ac.signal);
  return { el, calls, gone, tick: async (ms) => { t.mock.timers.tick(ms); for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); } };
}

test("a card find supplied stays through the page's poll", async (t) => {
  const d = await drive(t, "GEN-0003", { found: true, item: answeredOld });
  assert.ok(d.el.innerHTML.includes("Gift cards: refundable?"));
  await d.tick(10_000);
  assert.ok(d.calls.filter((c) => c.includes("needs/items")).length >= 2, "the poll read the list again");
  assert.ok(d.el.innerHTML.includes("Gift cards: refundable?"), "still there after the reread");
});

test("a still-open ask opens in Current once the list is read again; the other answers are worded honestly", async (t) => {
  const open = { ...answeredOld, id: OPEN, open: true, layer: "current", readOnly: false, ask: { intent: "decision", detail: "Refundable?", questions: [] }, reference: { ref: "PAY-0146" } };
  const a = await drive(t, "PAY-0146", { found: true, open: true, id: OPEN }, { current: [open] });
  assert.equal(a.gone.length, 1);
  assert.match(a.gone[0], new RegExp(`layer=current.*open=${OPEN}|open=${OPEN}.*layer=current`));
  const cases = [
    [{ found: true, open: true, id: OPEN }, "PAY-0146 is still waiting on you, but this list hasn't caught up yet. Try again in a moment."],
    [{ found: false, ambiguous: true }, "More than one item has the ref GEN-0003. Search for it to choose."],
    [null, "GEN-0003 couldn't be looked up right now. Try again in a moment."],
    [{ found: false, why: "Pick your name first." }, "Pick your name first."],
    [{ found: false }, "No card has the ref GEN-0003."],
  ];
  for (const [answer, words] of cases) {
    const ref = answer?.open ? "PAY-0146" : "GEN-0003";
    const d = await drive(t, ref, answer);
    assert.ok(d.el.innerHTML.includes(words), `${JSON.stringify(answer)} -> ${words}`);
  }
});

test("a reference two cards carry (two machines set to the same letters) names several: Go to a ref says so, never opens the first", () => {
  const items = [{ id: "qitem-a", machine: null, reference: { ref: "MAC-0001" } }, { id: "qitem-b", machine: "laptop", reference: { ref: "MAC-0001" } },
    { id: "qitem-c", machine: "laptop", reference: { ref: "MAC-0002" } }];
  assert.equal(findRef(items, "mac-1"), SEVERAL);
  assert.equal(findRef(items, "MAC-0002")?.id, "qitem-c", "one card: that card");
  assert.equal(NWORDS.refAmbiguous("MAC-0001"), "More than one item has the ref MAC-0001. Search for it to choose.");
});
