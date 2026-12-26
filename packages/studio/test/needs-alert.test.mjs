// The alert core, pure: which items of a Needs-you read deserve one desktop alert each. The rules it holds to — only a
// complete read answers; the first complete read (or a changed viewer's) is the baseline and alerts nothing; a new
// viewer-owned key alerts exactly once; the seen set is pruned to what the read presents, bounded by age. The viewer-owned
// test is the badge's own population (one predicate, never a second derivation): with nobody chosen every current item
// counts (the badge's "everyone"), with a person chosen the unattributed-and-theirs ones (the server's view rewrite strips
// `for` from exactly those).
import test from "node:test";
import assert from "node:assert/strict";
import { alertable, countsAsYours, seenKey, VIEWER_DEFAULT } from "../web/shell/needs-alert.mjs";

const item = (id, extra = {}) => ({ id, layer: "current", ...extra });
const read = (items, extra = {}) => ({ known: true, items, counts: { current: items.length }, ...extra });
const NOW = Date.parse("2026-12-23T21:00:00Z");

test("the first complete read is the baseline: it fills the set and alerts nothing", () => {
  const r = alertable(read([item("a"), item("b")]), { seen: null, chosen: "maya@x", now: NOW });
  assert.deepEqual(r.alerts, []);
  assert.deepEqual([...r.seen.keys()].sort(), ["a", "b"]);
});

test("a failed read alerts nothing and keeps the set unchanged", () => {
  const seen = new Map([["a", NOW]]);
  const r = alertable({ known: false, why: "x" }, { seen, chosen: "maya@x", now: NOW });
  assert.deepEqual(r.alerts, []);
  assert.deepEqual(r.seen, seen);
  assert.equal(r.seen, seen, "the same set object, not a copy that lost nothing");
});

test("a partial or still-incomplete read alerts nothing and keeps the set unchanged", () => {
  for (const extra of [{ partial: "machine-b couldn't be checked just now" }, { machinesDown: ["machine-b"] }]) {
    const seen = new Map([["a", NOW]]);
    const r = alertable(read([item("a"), item("b")], extra), { seen, chosen: "maya@x", now: NOW });
    assert.deepEqual(r.alerts, [], JSON.stringify(extra));
    assert.equal(r.seen, seen, JSON.stringify(extra));
    assert.equal(r.incomplete, true, `an incomplete read says so (${JSON.stringify(extra)})`);
  }
});

test("an incomplete read with nothing stored keeps nothing stored: it never hands back an empty set", () => {
  for (const bad of [{ known: false, why: "x" }, { ok: false, why: "down" }, { known: true, referencesKnown: false, items: [] }]) {
    const r = alertable(bad, { seen: null, chosen: null, now: NOW });
    assert.equal(r.incomplete, true, JSON.stringify(bad));
    assert.equal(r.seen, null, `nothing stored stays nothing (${JSON.stringify(bad)})`);
  }
});

test("a new viewer-owned key alerts exactly once, then not again", () => {
  const seen = new Map([["a", NOW]]);
  const first = alertable(read([item("a"), item("b")]), { seen, chosen: "maya@x", now: NOW });
  assert.deepEqual(first.alerts, ["b"]);
  const second = alertable(read([item("a"), item("b")]), { seen: first.seen, chosen: "maya@x", now: NOW });
  assert.deepEqual(second.alerts, []);
});

test("a viewer change is a new baseline: no alerts, the set refilled for the new person", () => {
  const seen = new Map([["a", NOW]]);
  const r = alertable(read([item("a"), item("c")]), { seen, chosen: "other@y", viewerChanged: true, now: NOW });
  assert.deepEqual(r.alerts, []);
  assert.deepEqual([...r.seen.keys()].sort(), ["a", "c"]);
});

test("with a person chosen, only the unattributed-and-theirs items alert; other people's named asks never do", () => {
  const mine = item("mine"), unattributed = item("team"), theirs = item("theirs", { for: { address: "someone@else" } });
  const r = alertable(read([mine, unattributed, theirs]), { seen: null, chosen: "maya@x", now: NOW });
  assert.deepEqual(r.alerts, [], "the baseline fills first");
  const next = alertable(read([mine, unattributed, theirs, item("new")]), { seen: r.seen, chosen: "maya@x", now: NOW });
  assert.deepEqual(next.alerts, ["new"], "only the new unattributed item");
  assert.deepEqual([...next.seen.keys()].sort(), ["mine", "new", "team"]);
});

test("with nobody chosen, the alert set equals the badge's yours population: named asks count too", () => {
  const named = item("named", { for: { address: "maya@x" } }), plain = item("plain");
  assert.equal(countsAsYours(named, null), true, "the badge's everyone mode counts named asks");
  assert.equal(countsAsYours(plain, null), true);
  const r = alertable(read([named, plain]), { seen: null, chosen: null, now: NOW });
  assert.deepEqual(r.alerts, [], "baseline");
  const next = alertable(read([named, plain, item("new", { for: { address: "maya@x" } })]), { seen: r.seen, chosen: null, now: NOW });
  assert.deepEqual(next.alerts, ["new"], "in no-viewer mode a new named ask alerts, as the badge would count it");
});

test("the seen set prunes to the keys the read presents, bounded by age", () => {
  const seen = new Map([["gone", NOW], ["old", NOW - 8 * 24 * 3600 * 1000], ["kept", NOW]]);
  const r = alertable(read([item("kept"), item("new")]), { seen, chosen: "maya@x", now: NOW });
  assert.deepEqual(r.alerts, ["new"]);
  assert.deepEqual([...r.seen.keys()].sort(), ["kept", "new"], "gone dropped (absent), old dropped (past the 7-day bound)");
});

test("only current-layer items alert: an item that moved to later or fyi does not", () => {
  const r = alertable(read([item("later", { layer: "later" }), item("fyi", { layer: "fyi" }), item("now")]), { seen: null, chosen: "maya@x", now: NOW });
  assert.deepEqual([...r.seen.keys()].sort(), ["now"]);
  const next = alertable(read([item("later", { layer: "later" }), item("now")]), { seen: r.seen, chosen: "maya@x", now: NOW });
  assert.deepEqual(next.alerts, [], "the later item never alerted");
});

test("the seen key names the viewer, with a fixed sentinel for nobody chosen", () => {
  assert.equal(seenKey("maya@x"), "openrig.needs.seen:maya@x");
  assert.equal(seenKey(null), `openrig.needs.seen:${VIEWER_DEFAULT}`);
  assert.equal(VIEWER_DEFAULT, "~default");
});

test("an item from another machine keys by its machine-qualified identity, and two machines' same raw id never collapse", () => {
  const seen = new Map([["q1", NOW]]);   // the home machine's q1, already seen
  const r = alertable(read([item("q1"), item("q1", { machine: "station-b" }), item("q2", { machine: "station-b" })]), { seen, chosen: "maya@x", now: NOW });
  assert.deepEqual(r.alerts.sort(), ["station-b/q1", "station-b/q2"], "the remote q1 is a different item from the home q1");
  assert.deepEqual([...r.seen.keys()].sort(), ["q1", "station-b/q1", "station-b/q2"]);
  const next = alertable(read([item("q1"), item("q1", { machine: "station-b" })]), { seen: r.seen, chosen: "maya@x", now: NOW });
  assert.deepEqual(next.alerts, [], "each machine's item alerted once, never merged");
});

test("a read whose references are unknown is incomplete: it alerts nothing and keeps the set", () => {
  const seen = new Map([["q1", NOW]]);
  const r = alertable(read([item("q2")], { referencesKnown: false }), { seen, chosen: "maya@x", now: NOW });
  assert.deepEqual(r.alerts, [], "unknown references make the list's identity untrustworthy: no alerts");
  assert.deepEqual([...r.seen.keys()], ["q1"], "and the protected set is kept");
});
