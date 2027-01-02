// The Conversation's loaded history as pages (web/places/agents/history-pages.mjs): it stays near HISTORY_CAP by letting go of whole
// pages farthest from the reader, keeping each one's exact window so "Show earlier messages" and "Show later messages" read it again
// exactly. A record here is one line per message, 100 bytes each: message i is the line at 100 * i.
import test from "node:test";
import assert from "node:assert/strict";
import { HISTORY_CAP, PAGE_MESSAGES, capPages, addGap, trimToWindow, windowOf, windowPage, loadedCount, joinWindows, syncStep, earlierRead, laterRead, forwardPage, jumpHistory } from "../web/places/agents/history-pages.mjs";
import * as index from "../web/places/agents/index.mjs";
import { gapPages } from "../web/places/agents/index.mjs";

const m = (i) => ({ id: `m${i}`, from: i % 2 ? "agent" : "me", text: `message ${i}` });
let ids = 0;
const mint = (from, to, messages) => ({ id: ++ids, from, to, messages, v: 0 });
/** A page of messages lo..hi-1. */
const page = (lo, hi) => mint(lo * 100, hi * 100, Array.from({ length: hi - lo }, (_, k) => m(lo + k)));
/** Pages of n messages each, from lo up to hi. */
const pages = (lo, hi, n = 200) => { const out = []; for (let x = lo; x < hi; x += n) out.push(page(x, Math.min(hi, x + n))); return out; };
const spans = (list) => list.map((p) => [p.from / 100, p.to / 100]);

test("the cap and page size, and the index re-exports the page model", () => {
  assert.equal(HISTORY_CAP, 2000);
  assert.equal(PAGE_MESSAGES, 200);
  assert.equal(index.HISTORY_CAP, HISTORY_CAP);
  assert.equal(index.capPages, capPages);
});

test("a press back past the cap lets go of the pages at the bottom, never the page it just read", () => {
  const list = [page(4000, 4200), ...pages(4200, 6200)];   // 11 pages of 200: the new one on top
  assert.equal(loadedCount(list), 2200);
  const c = capPages(list, { end: "bottom", reader: 0 });
  assert.deepEqual(spans(c.pages), spans(list.slice(0, 10)));
  assert.deepEqual(spans(c.bottom), [[6000, 6200]], "the page just above the newest window");
  assert.deepEqual(c.top, []);
  assert.equal(loadedCount(c.pages), HISTORY_CAP);
  // Several over at once: all of them, oldest first.
  const three = capPages([page(3600, 4000), ...pages(4000, 6200)], { end: "bottom", reader: 0 });
  assert.deepEqual(spans(three.bottom), [[5600, 5800], [5800, 6000], [6000, 6200]]);
  // A page bigger than the cap alone stays: one page is always kept.
  assert.deepEqual(spans(capPages([page(0, 2500)], { end: "bottom", reader: 0 }).pages), [[0, 2500]]);
  // Within the cap: nothing goes.
  const within = capPages(pages(0, 2000), { end: "bottom", reader: 0 });
  assert.deepEqual([within.pages.length, within.top, within.bottom], [10, [], []]);
});

test("Show later past the cap lets go of the pages at the top, never the page it just read", () => {
  const list = [...pages(4000, 6000), page(6000, 6200)];
  const c = capPages(list, { end: "top", reader: list.length - 1 });
  assert.deepEqual(spans(c.top), [[4000, 4200]]);
  assert.deepEqual(c.bottom, []);
  assert.deepEqual(spans(c.pages).at(-1), [6000, 6200]);
  // It stops at the page it just read even when that leaves it over the cap.
  const big = capPages([page(0, 100), page(100, 2600)], { end: "top", reader: 1 });
  assert.deepEqual([spans(big.top), spans(big.pages)], [[[0, 100]], [[100, 2600]]]);
});

test("growing at the bottom: the end farther from the reader goes, never the reader's own page", () => {
  const list = pages(0, 2200);   // 11 pages
  // Reading the newest messages (below every page): the top goes.
  assert.deepEqual(spans(capPages(list, { reader: list.length }).top), [[0, 200]]);
  assert.deepEqual(spans(capPages(list).top), [[0, 200]], "no reader given: the newest window");
  // Reading the top page: the bottom goes.
  assert.deepEqual(spans(capPages(list, { reader: 0 }).bottom), [[2000, 2200]]);
  // Reading near the bottom: the top goes.
  assert.deepEqual(spans(capPages(list, { reader: 9 }).top), [[0, 200]]);
  // Reading in the middle with three pages over: the farther end each time, around the reader.
  const more = pages(0, 2600);   // 13 pages, reader at 3: the bottom is farther
  const c = capPages(more, { reader: 3 });
  assert.deepEqual([spans(c.top), spans(c.bottom)], [[], [[2000, 2200], [2200, 2400], [2400, 2600]]]);
  assert.ok(c.pages.some((p) => p === more[3]), "the reader's page stays");
});

test("a page let go keeps its exact window, and is read again with it", () => {
  const p = page(4000, 4200);
  assert.deepEqual(windowOf(p), { from: 400000, to: 420000, n: 200 });
  assert.deepEqual(windowPage(windowOf(p), "0123456789abcdef"), { before: 420000, after: 400000, generation: "0123456789abcdef" });
  assert.deepEqual(windowPage({ from: 0, to: 5000 }, ""), { before: 5000 }, "the record's start needs no stop");
});

test("which page Show later reads again: the one nearest below the loaded run; Show earlier: the last one above, then further back", () => {
  const s = { pages: pages(4000, 6000), above: [{ from: 360000, to: 380000, n: 200 }, { from: 380000, to: 400000, n: 200 }], below: [{ from: 600000, to: 620000, n: 200 }, { from: 620000, to: 640000, n: 200 }], from: 360000, frontier: 640000, gen: "g" };
  assert.deepEqual(laterRead(s), { window: s.below[0], page: { before: 620000, after: 600000, generation: "g" } });
  assert.deepEqual(earlierRead(s), { window: s.above[1], page: { before: 400000, after: 380000, generation: "g" } });
  assert.deepEqual(earlierRead({ ...s, above: [] }), { window: null, page: { before: 360000, generation: "g" } }, "nothing let go above: a new page back");
  assert.equal(earlierRead({ ...s, above: [], from: undefined }), null, "the record's start");
  assert.equal(laterRead({ ...s, below: [] }), null);
});

test("gapPages says each page's window, so a gap can be kept as windows and read again exactly", async () => {
  // Pages of 3 lines back from 2000 to 1000; message i at 100 * i.
  const read = async (p) => { const hi = p.before / 100, lo = Math.max((p.after ?? 0) / 100, hi - 3); return { ok: true, messages: Array.from({ length: hi - lo }, (_, k) => m(lo + k)), ...(lo > (p.after ?? 0) / 100 ? { olderFrom: lo * 100 } : {}) }; };
  const g = await gapPages(read, { before: 1700, after: 1000 });
  assert.equal(g.ok, true);
  assert.deepEqual(g.pages.map((p) => [p.from, p.to, p.messages.map((x) => x.id)]), [[1000, 1100, ["m10"]], [1100, 1400, ["m11", "m12", "m13"]], [1400, 1700, ["m14", "m15", "m16"]]]);
  assert.deepEqual(g.messages.map((x) => x.id), ["m10", "m11", "m12", "m13", "m14", "m15", "m16"]);
  // A window read again: one read, the same messages.
  const again = await gapPages(read, windowPage({ from: 1100, to: 1400 }, ""));
  assert.deepEqual([again.pages.length, again.messages.map((x) => x.id)], [1, ["m11", "m12", "m13"]]);
  // From the record's start: the last page's window starts at 0.
  const all = await gapPages(read, { before: 400 });
  assert.deepEqual(all.pages.map((p) => [p.from, p.to]), [[0, 100], [100, 400]]);
  // A failed read keeps its code.
  assert.deepEqual(await gapPages(async () => ({ ok: false, error: "record_changed" }), { before: 5 }), { ok: false, messages: [], error: "record_changed" });
});

test("what the newest window leaves behind: windows only while pages below the loaded run were let go, else messages on the loaded run", () => {
  const gap = [{ from: 640000, to: 640100, messages: [m(6400)] }, { from: 640100, to: 640300, messages: [m(6401), m(6402)] }];
  // Windows below: the gap becomes more of them, joined while small.
  const below = [{ from: 600000, to: 620000, n: 200 }, { from: 620000, to: 640000, n: 10 }];
  const w = addGap({ pages: pages(4000, 6000), below }, gap, mint);
  assert.deepEqual(w.below, [{ from: 600000, to: 620000, n: 200 }, { from: 620000, to: 640300, n: 13 }]);
  assert.equal(loadedCount(w.pages), 2000, "nothing joins the loaded run");
  // Never joined into a window being read again.
  assert.deepEqual(addGap({ pages: [], below: [below[0], below[1]] }, gap, mint, below[1]).below, [below[0], below[1], { from: 640000, to: 640300, n: 3 }]);
  // No windows below: the messages join the last page while it stays within PAGE_MESSAGES, else a new page starts.
  const small = page(6390, 6400), loaded = [page(6000, 6390), small];
  const g = addGap({ pages: loaded, below: [] }, gap, mint);
  assert.deepEqual(spans(g.pages), [[6000, 6390], [6390, 6403]]);
  assert.deepEqual(g.pages[1].messages.map((x) => x.id), [...small.messages.map((x) => x.id), "m6400", "m6401", "m6402"]);
  assert.equal(g.pages[1].id, small.id, "the same page, so its block draws again");
  assert.ok(g.pages[1].v > small.v, "its version moves on");
  assert.equal(loaded[1], small, "pure: the pages given aren't changed");
  const full = addGap({ pages: [page(6200, 6400)], below: [] }, gap, mint);
  assert.deepEqual(spans(full.pages), [[6200, 6400], [6400, 6403]], "the first gap page starts a new page; the second joins it");
  assert.deepEqual(full.pages[1].messages.length, 3);
  assert.deepEqual(joinWindows([], [{ from: 0, to: 100, n: 150 }, { from: 100, to: 200, n: 51 }]), [{ from: 0, to: 100, n: 150 }, { from: 100, to: 200, n: 51 }], "never past PAGE_MESSAGES");
});

test("a widening newest window trims what it covers: windows below by offset, loaded messages by id", () => {
  const s = { pages: pages(4000, 6000), below: [{ from: 600000, to: 620000, n: 200 }, { from: 620000, to: 640000, n: 200 }] };
  // Into the windows: the last one ends where the window now starts.
  assert.deepEqual(trimToWindow(s, 630000, "m6300").below, [{ from: 600000, to: 620000, n: 200 }, { from: 620000, to: 630000, n: 200 }]);
  assert.equal(trimToWindow(s, 630000, "m6300").pages, s.pages);
  assert.deepEqual(trimToWindow(s, 620000, "m6200").below, [{ from: 600000, to: 620000, n: 200 }], "a whole window covered goes");
  // Past them into the loaded pages: by the window's first message id; a page left empty goes.
  const t = trimToWindow(s, 590000, "m5900");
  assert.deepEqual([spans(t.pages).at(-1), t.below], [[5800, 5900], []]);
  assert.equal(t.pages.at(-1).messages.at(-1).id, "m5899");
  assert.deepEqual(spans(trimToWindow({ pages: pages(4000, 6000), below: [] }, 580000, "m5800").pages).at(-1), [5600, 5800]);
  // An overlap that can't be placed: start again.
  assert.equal(trimToWindow({ pages: pages(4000, 6000), below: [] }, 580000, "not-here"), null);
  assert.equal(trimToWindow({ pages: pages(4000, 6000), below: [] }, 580000, undefined), null);
});

test("each read of the newest window: a new record resets, a moved window reads its gap, a widened one trims, the same does nothing", () => {
  const base = { pages: pages(4000, 6000), above: [], below: [], from: 400000, frontier: 600000, gen: "g1" };
  assert.deepEqual(syncStep(base, { from: 600000, gen: "g1", firstId: "m6000" }), { kind: "none" });
  assert.deepEqual(syncStep(base, { from: 600000, gen: "g2", firstId: "m6000" }), { kind: "reset" }, "a new record");
  assert.deepEqual(syncStep(base, { from: undefined, gen: "g1" }), { kind: "reset" }, "a record that no longer pages");
  assert.deepEqual(syncStep(base, { from: 600300, gen: "g1", firstId: "m6003" }), { kind: "gap", before: 600300, after: 600000 });
  const t = syncStep(base, { from: 590000, gen: "g1", firstId: "m5900" });
  assert.equal(t.kind, "trim"); assert.deepEqual(spans(t.pages).at(-1), [5800, 5900]);
  assert.deepEqual(syncStep(base, { from: 590000, gen: "g1", firstId: "elsewhere" }), { kind: "reset" });
  // Only windows kept (every page let go): still in step, not reset.
  assert.deepEqual(syncStep({ ...base, pages: [], above: [{ from: 400000, to: 600000, n: 200 }] }, { from: 600100, gen: "g1" }), { kind: "gap", before: 600100, after: 600000 });
  // Nothing loaded: the paging follows the newest window.
  const none = { pages: [], above: [], below: [], from: 600000, frontier: 600000, gen: "g1" };
  assert.deepEqual(syncStep(none, { from: 600000, gen: "g1" }), { kind: "none" });
  assert.deepEqual(syncStep(none, { from: 600100, gen: "g1" }), { kind: "reset" });
});

test("a search hit opened in place: its page is the loaded run, the stretch to the newest window is one open window, read forward", () => {
  const mintP = (from, to, n) => ({ id: from, from, to, messages: Array.from({ length: n }, (_, i) => ({ id: `${from}-${i}` })), v: 0 });
  const j = jumpHistory(9000, mintP(2000, 3000, 40));
  assert.deepEqual([j.pages.length, j.above, j.below, j.from], [1, [], [{ from: 3000, to: 9000, n: 0, open: true }], 2000]);
  assert.deepEqual(jumpHistory(9000, mintP(0, 9000, 5)).below, [], "a page that reaches the newest window leaves nothing between");
  assert.equal(jumpHistory(9000, mintP(0, 100, 5)).from, undefined, "a hit at the record's start: nothing further back");
  // Show later messages reads an open window forward, from its start, stopped at its end.
  const s = { pages: j.pages, above: [], below: j.below, from: 2000, frontier: 9000, gen: "0123456789abcdef" };
  assert.deepEqual(laterRead(s), { window: j.below[0], page: { forward: 3000, forwardUntil: 9000, generation: "0123456789abcdef" }, forward: true });
  assert.deepEqual(forwardPage({ from: 5, to: 6, n: 0, open: true }, ""), { forward: 5, forwardUntil: 6 });
  // An exact window below still reads back exactly.
  assert.equal(laterRead({ ...s, below: [{ from: 3000, to: 4000, n: 9 }] }).forward, undefined);
});

test("open windows: what meets an open window's end joins it (still open); exact windows never join one; a widening newest window trims it", () => {
  const open = { from: 3000, to: 9000, n: 0, open: true };
  assert.deepEqual(joinWindows([open], [{ from: 9000, to: 9500, n: 7 }]), [{ from: 3000, to: 9500, n: 0, open: true }], "the newest window moved on: still unread");
  assert.deepEqual(joinWindows([{ from: 1000, to: 3000, n: 4 }], [open]), [{ from: 1000, to: 3000, n: 4 }, open], "an exact window never takes in an open one");
  assert.deepEqual(joinWindows([open], [{ from: 9000, to: 9500, n: 7 }], open), [open, { from: 9000, to: 9500, n: 7 }], "not while it's being read");
  const t = trimToWindow({ pages: [], below: [open] }, 8000, "x");
  assert.deepEqual(t, { pages: [], below: [{ from: 3000, to: 8000, n: 0, open: true }] }, "cut at the window's new start, still open");
});

// CodeRabbit on #5747: a queue request's bubble goes once its hand-off is in the record, in the newest window or a loaded page above it.
test("a queue request's hand-off is found by its id in the newest window and in this record's loaded pages, never in an uncertain one", async () => {
  const { filedHandoffs } = await import("../web/places/agents/history-pages.mjs");
  const h = (/** @type {string} */ id) => ({ from: "other", handoff: true, qitemId: id, text: "Are you there?" });
  const page = (/** @type {any[]} */ messages, extra = {}) => ({ id: 1, from: 0, to: 1, messages, v: 1, ...extra });
  assert.ok(filedHandoffs([h("qitem-wake-a")], [], false).has("qitem-wake-a"), "the newest window");
  assert.ok(filedHandoffs([], [page([h("qitem-wake-b")])], false).has("qitem-wake-b"), "a loaded page above it");
  assert.ok(!filedHandoffs([], [page([h("qitem-wake-c")], { unconfirmed: true })], false).has("qitem-wake-c"), "an uncertain page: not this record's for sure");
  assert.ok(!filedHandoffs([], [page([h("qitem-wake-d")])], true).has("qitem-wake-d"), "a read that can't say it's the same record");
  assert.ok(!filedHandoffs([{ from: "other", text: "Are you there?", qitemId: "qitem-wake-e" }], [], false).has("qitem-wake-e"), "only a hand-off");
});
