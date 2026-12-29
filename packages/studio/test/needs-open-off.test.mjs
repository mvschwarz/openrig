// A Needs you link that names a card's machine (lab/qitem-…) or a ref, opened while a machine isn't connected, through the page itself
// (needs.main): a machine that wasn't read may hold the card, so the page says it couldn't be checked, never "isn't waiting on you any more".
// Machines that were read, or are down, answer as before. Names are invented.
import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import needs from "../web/places/needs/index.mjs";
import { fakeEl } from "./browser/tpl-string.mjs";

let saved;
beforeEach(() => { saved = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}) }; globalThis.location = { pathname: "/needs", search: "" }; globalThis.CSS = { escape: (s) => s }; });
afterEach(() => { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v; });

const signal = new AbortController().signal;
const other = { id: "qitem-other-1", title: "Something else", revision: "r1", layer: "current", open: true, assignee: { kind: "you", address: "maya@external" },
  from: { kind: "agent", name: "impl", address: "impl@team" }, reference: { ref: "GEN-0001" }, ask: { intent: "fyi" } };
const view = (extra) => ({ known: true, viewKey: "maya", items: [other], counts: { current: 1 }, workstreams: [], unregistered: [], none: 1, canWrite: true, canAnswer: true,
  machinesCovered: ["home"], ...extra });
const page = async (route, extra, find = { ok: true, found: false }) => {
  const calls = [];
  const ctx = { api: async (u) => { calls.push(u); return String(u).startsWith("/api/places/needs/find") ? find : view(extra); }, href: () => "/needs", badge() {}, go() {},
    store: { get: () => null, set() {} } };
  const e = fakeEl({ innerHTML: "", listeners: {}, contains: () => true, querySelector: () => null, addEventListener(t, fn) { this.listeners[t] = fn; } });
  await needs.main(e, { layer: "current", stream: "all", ...route }, ctx, signal);
  return { html: e.innerHTML, calls };
};
const GONE = /That item isn't waiting on you any more\./;

test("a machine link to a machine that isn't connected says it couldn't be checked; a read machine, or another machine off, says it isn't waiting", async () => {
  const off = await page({ open: "lab/qitem-x" }, { machinesOff: [{ id: "lab", name: "Lab" }] });
  assert.match(off.html, /data-open-unread/, "lab wasn't read: the card may be there");
  assert.doesNotMatch(off.html, GONE);
  const read = await page({ open: "lab/qitem-x" }, { machinesCovered: ["home", "lab"] });
  assert.match(read.html, GONE, "lab was read and the card isn't there");
  assert.doesNotMatch(read.html, /data-open-unread/);
  const elsewhere = await page({ open: "lab/qitem-x" }, { machinesCovered: ["home", "lab"], machinesOff: [{ id: "attic", name: "Attic" }] });
  assert.match(elsewhere.html, GONE, "another machine being off says nothing about lab's card");
  const down = await page({ open: "lab/qitem-x" }, { machinesDown: [{ id: "lab", name: "Lab" }], partial: true });
  assert.match(down.html, /data-open-unread/, "a machine that's down, as before");
});

test("a ref link no view holds: couldn't be looked up while a machine isn't connected; 'No card has the ref' only when every machine was read", async () => {
  const off = await page({ ref: "GEN-0042" }, { machinesOff: [{ id: "lab", name: "Lab" }] });
  assert.match(off.html, /GEN-0042 couldn(’|'|&#39;)t be looked up right now/);
  assert.doesNotMatch(off.html, /No card has the ref/);
  const read = await page({ ref: "GEN-0042" }, {});
  assert.match(read.html, /No card has the ref GEN-0042\./);
  const said = await page({ ref: "GEN-0042" }, { machinesOff: [{ id: "lab", name: "Lab" }] }, { ok: true, found: false, why: "Nothing by that name was ever on this machine." });
  assert.match(said.html, /Nothing by that name was ever on this machine\./, "find's own definite answer still stands");
});

test("a bare id no view holds, while another machine is off: find's answer on this machine still opens it; with none, it couldn't be checked", async () => {
  const old = { ...other, id: "qitem-old-1", title: "Ship the March report", layer: "decided", open: false, reference: { ref: "GEN-0007" } };
  const off = { machinesOff: [{ id: "lab", name: "Lab" }] };
  const found = await page({ open: "qitem-old-1" }, off, { ok: true, found: true, item: old });
  assert.ok(found.calls.some((u) => String(u).startsWith("/api/places/needs/find")), "this machine's answer is looked up");
  assert.match(found.html, /Ship the March report/, "and the answered card opens");
  assert.doesNotMatch(found.html, /data-open-unread/);
  const none = await page({ open: "qitem-old-1" }, off, { ok: true, found: false, why: "Nothing by that name was ever on this machine." });
  assert.match(none.html, /data-open-unread/, "not on this machine, and Lab wasn't read: couldn't be checked");
  assert.doesNotMatch(none.html, GONE);
});

/** The page as the router runs it: each go() aborts the page on screen, and one back to this address enters it again. The page's
 *  rereads are what a return to the tab starts (visibilitychange), as its poll does. */
const routed = (/** @type {any} */ route, /** @type {() => any} */ viewNow, /** @type {() => any} */ findNow) => {
  const s = { gone: /** @type {string[]} */ ([]), show: async () => {}, entered: /** @type {Promise<void>} */ (Promise.resolve()), el: /** @type {any} */ (null) };
  globalThis.document = { querySelector: () => ({}), visibilityState: "visible", addEventListener: (/** @type {string} */ t, /** @type {any} */ fn) => { if (t === "visibilitychange") s.show = fn; } };
  let ac = new AbortController();
  const enter = () => { s.el = fakeEl({ innerHTML: "", listeners: {}, contains: () => true, querySelector: () => null, addEventListener(t, fn) { this.listeners[t] = fn; } });
    return needs.main(s.el, { layer: "current", stream: "all", ...route }, ctx, ac.signal); };
  const ctx = { api: async (/** @type {string} */ u) => (String(u).startsWith("/api/places/needs/find") ? findNow() : viewNow()), href: (/** @type {any} */ x) => JSON.stringify(x), badge() {},
    go: (/** @type {string} */ u) => { s.gone.push(u); ac.abort(); ac = new AbortController(); if (u === location.pathname + location.search) s.entered = enter(); },
    store: { get: () => null, set() {} } };
  s.entered = enter();
  return s;
};

test("a bare id that couldn't be checked while a machine was off is looked up again once that machine answers, and its card opens", async () => {
  const card = { ...other, id: "qitem-lab-1", title: "Approve the lab budget", machine: "lab", machineName: "Lab" };
  let extra = /** @type {any} */ ({ machinesOff: [{ id: "lab", name: "Lab" }] });
  const s = routed({ open: "qitem-lab-1" }, () => view(extra), () => ({ ok: true, found: false }));
  await s.entered;
  assert.match(s.el.innerHTML, /data-open-unread/, "Lab is off: the card couldn't be checked");
  extra = { machinesCovered: ["home", "lab"], items: [other, card] };   // Lab answers, and the card is there
  await s.show(); await s.entered;
  assert.ok(s.gone.includes(JSON.stringify({ needs: { layer: "current", open: "lab/qitem-lab-1" } })),
    `the card opens in its view once Lab has answered, never stuck on "couldn't be checked"; went to: ${JSON.stringify(s.gone)}`);
});

test("a bare id still unknown once every machine answers says what it can, and the page doesn't keep entering itself", async () => {
  let extra = /** @type {any} */ ({ machinesOff: [{ id: "lab", name: "Lab" }] }), find = /** @type {any} */ ({ ok: true, found: false });
  const s = routed({ open: "qitem-lab-2" }, () => view(extra), () => find);
  await s.entered;
  assert.match(s.el.innerHTML, /data-open-unread/);
  extra = { machinesCovered: ["home", "lab"] }; find = { ok: false };   // every machine read, but this machine's own lookup fails
  await s.show(); await s.entered;
  assert.match(s.el.innerHTML, /data-open-unread/, "the lookup still couldn't be told: it stays said");
  const went = s.gone.length;
  extra = { machinesCovered: ["home", "lab"], counts: { current: 2 } };   // a later read, still whole
  await s.show(); await s.entered;
  assert.equal(s.gone.length, went, "asked again once, not on every read");
});
