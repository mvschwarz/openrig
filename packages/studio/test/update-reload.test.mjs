// Studio updating under an open page: running boxes now take studio-ui updates by themselves, and the
// open page must take it gently: it says what's happening while the server restarts, says when it has been updated (with Reload, never by
// itself), and Reload keeps what the person typed. These drive web/shell/update.mjs with fake timers, a fake info read and fake boxes, and
// the real ctx.api (web/shell/api.mjs) with a fake fetch.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { updateWatch, versionOf, carriesTyped, carries, typedBoxes, snapshotTyped, restoreTyped, reloadKeepingTyped, resumeCarry, onReach, CARRY_KEY,
  AWAY_CHECK_MS, QUIET_CHECK_MS, UPDATE_WORDS, TURN_ON_WORDS, TURNING_FRESH_MS, turningOf, bandOf } from "../web/shell/update.mjs";
import { api } from "../web/shell/api.mjs";

const v1 = { uiVersion: "0.4.0", uiCommit: "f2efc38f" }, v2 = { uiVersion: "0.4.0", uiCommit: "c0ffee12" };
const away = { ok: false, status: 0, why: "This machine isn't answering." };

function timers() {
  const q = [];
  return { q, setTimer: (fn, ms) => { const t = { fn, ms }; q.push(t); return t; }, clearTimer: (t) => { const i = q.indexOf(t); if (i >= 0) q.splice(i, 1); },
    async fire() { const t = q.shift(); assert.ok(t, "a check is scheduled"); await t.fn(); return t.ms; } };
}

test("the watcher: away on an unreached request, back when it answers the same version, 'updated' on another (and it keeps watching)", async () => {
  const t = timers(); let answer = v1; const seen = [];
  const w = updateWatch({ readInfo: async () => answer, setTimer: t.setTimer, clearTimer: t.clearTimer });
  w.events.addEventListener("change", () => seen.push(w.state));
  w.start(v1);
  assert.equal(t.q[0].ms, QUIET_CHECK_MS, "a quiet check while all is well");
  w.noteAnswer(200); assert.equal(w.state, "ok");
  w.noteAnswer(0); assert.equal(w.state, "away");
  assert.deepEqual(t.q.map((x) => x.ms), [AWAY_CHECK_MS], "checks again by itself, soon");
  answer = away; assert.equal(await t.fire(), AWAY_CHECK_MS); assert.equal(w.state, "away", "still not answering");
  answer = v1; await t.fire(); assert.equal(w.state, "ok", "the same version: it was a restart, the band goes");
  w.noteAnswer(0); answer = v2; await t.fire();
  assert.equal(w.state, "updated");
  assert.deepEqual(t.q.map((x) => x.ms), [QUIET_CHECK_MS], "it keeps watching: the server can still go away or change again");
  assert.deepEqual(seen, ["away", "ok", "away", "updated"]);
});

test("the watcher: a restart the page never hit still shows as 'updated' at the quiet check; any answer (a sign-in refusal too) ends 'away'", async () => {
  const t = timers(); let answer = v1;
  const w = updateWatch({ readInfo: async () => answer, setTimer: t.setTimer, clearTimer: t.clearTimer });
  w.start(v1); answer = v2; assert.equal(await t.fire(), QUIET_CHECK_MS); assert.equal(w.state, "updated");
  const t2 = timers();
  const w2 = updateWatch({ readInfo: async () => ({ ok: false, status: 401, why: "Sign in to this Studio first." }), setTimer: t2.setTimer, clearTimer: t2.clearTimer });
  w2.start(v1); w2.noteAnswer(0); await t2.fire(); assert.equal(w2.state, "ok", "the server answered; the sign-in band says the rest");
  // The watcher's own read through a gateway that answers for a stopped UI stays 'away'.
  const t4 = timers(); let gwAnswer = { ok: false, status: 502, unreached: true, why: "x" };
  const w4 = updateWatch({ readInfo: async () => gwAnswer, setTimer: t4.setTimer, clearTimer: t4.clearTimer });
  w4.start(v1); w4.noteAnswer(0); await t4.fire(); assert.equal(w4.state, "away");
  gwAnswer = v1; await t4.fire(); assert.equal(w4.state, "ok");
  // A hidden tab doesn't read while all is well; it still reads while away.
  const t3 = timers(); let reads = 0;
  const w3 = updateWatch({ readInfo: async () => { reads++; return v1; }, setTimer: t3.setTimer, clearTimer: t3.clearTimer, visible: () => false });
  w3.start(v1); await t3.fire(); assert.equal(reads, 0);
  w3.noteAnswer(0); await t3.fire(); assert.equal(reads, 1); assert.equal(w3.state, "ok");
});

test("versionOf: uiVersion and uiCommit; a plain checkout's 'unknown' commit or a failed read says nothing", () => {
  assert.equal(versionOf(v1), "0.4.0@f2efc38f");
  assert.equal(versionOf({ uiVersion: "0.4.0", uiCommit: "unknown" }), "0.4.0@");
  assert.equal(versionOf({}), null); assert.equal(versionOf(away), null); assert.equal(versionOf(null), null);
  // An unknown base never turns into 'updated' (nothing to compare).
  const t = timers(); const w = updateWatch({ readInfo: async () => v2, setTimer: t.setTimer, clearTimer: t.clearTimer });
  w.start({}); w.noteAnswer(0); return t.fire().then(() => assert.equal(w.state, "ok"));
});

test("a server swap under an open page on a plain checkout (commit unknown, same package version) shows as updated: uiBuild tells them apart", async () => {
  const a = { uiVersion: "0.4.0", uiCommit: "unknown", uiBuild: "aaaa1111bbbb2222" }, b = { ...a, uiBuild: "cccc3333dddd4444" };
  assert.equal(versionOf(a), "0.4.0@#aaaa1111bbbb2222");
  assert.equal(versionOf({ ...a, uiBuild: "unknown" }), "0.4.0@");
  let now = a; const t = timers();
  const w = updateWatch({ readInfo: async () => now, setTimer: t.setTimer, clearTimer: t.clearTimer });
  w.start(a); await t.fire(); assert.equal(w.state, "ok");
  now = b; await t.fire(); assert.equal(w.state, "updated");
  now = a; await t.fire(); assert.equal(w.state, "ok");   // swapped back: this page's own code again
});

test("ctx.api reports reach: a fetch that never reached the server is 0; a page leaving (an aborted fetch) is not; any answer is its status", async () => {
  const seen = []; onReach((s) => seen.push(s));
  const saved = globalThis.fetch;
  try {
    globalThis.fetch = async () => { throw new TypeError("fetch failed"); };
    assert.equal((await api("/api/x")).status, 0);
    const ac = new AbortController(); ac.abort();
    globalThis.fetch = async () => { throw Object.assign(new Error("aborted"), { name: "AbortError" }); };
    await api("/api/x", { signal: ac.signal });
    await api("/api/x");   // an AbortError without our signal (the browser's own) is not 'away' either
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    await api("/api/x");
    // A Hosted Studio's UI restarting behind its gateway (cloudflared's 502 / Cloudflare's 530 with no JSON is 'away';
    // Studio's own 502 (an unconfirmed write, with its JSON) is an answer.
    globalThis.fetch = async () => new Response("<html>Bad gateway</html>", { status: 502, headers: { "content-type": "text/html" } });
    const gw = await api("/api/x"); assert.equal(gw.unreached, true);
    globalThis.fetch = async () => new Response("error code: 1033", { status: 530 });
    await api("/api/x");
    // Cloudflare's edge 502 for a stopped UI is JSON too (its problem shape, as seen on a Hosted box): still the gateway, still 'away'.
    globalThis.fetch = async () => new Response(JSON.stringify({ type: "https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-5xx-errors/error-502/",
      title: "Error 502: Bad gateway", status: 502, detail: "The origin web server returned an invalid or incomplete response to Cloudflare." }), { status: 502, headers: { "content-type": "application/json; charset=utf-8", server: "cloudflare" } });
    const edge = await api("/api/x"); assert.equal(edge.unreached, true);
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, outcome: "unknown", why: "Not confirmed." }), { status: 502, headers: { "content-type": "application/json" } });
    const own = await api("/api/x"); assert.equal(own.unreached, undefined); assert.equal(own.outcome, "unknown");
    // Studio's own 503 with its why (a queue or network read that failed) is an answer, not 'away'.
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, why: "The queue couldn't be read." }), { status: 503, headers: { "content-type": "application/json" } });
    const own503 = await api("/api/x", {}, { retries: [] }); assert.equal(own503.unreached, undefined);
    assert.deepEqual(seen, [0, 200, 0, 0, 0, 502, 503]);
  } finally { globalThis.fetch = saved; onReach(null); }
});

/** A box as the page draws it. */
function box({ tag = "textarea", type, label, value = "", scope, keep, noKeep = false, auto } = {}) {
  const attrs = { ...(type ? { type } : {}), ...(label ? { "aria-label": label } : {}), ...(auto ? { autocomplete: auto } : {}), ...(keep ? { "data-keep": keep } : {}) };
  const self = { tagName: tag.toUpperCase(), value, events: [], getAttribute: (k) => attrs[k] ?? null, dispatchEvent(e) { this.events.push(e.type); },
    // closest() starts at the box itself: its own data-keep wins, else a card element's data-id around it.
    closest(sel) { if (sel === "[data-no-keep]") return noKeep ? {} : null; if (keep) return self; return scope ? { getAttribute: (k) => (k === "data-id" ? scope : null) } : null; } };
  return self;
}
const page = (els) => ({ els, querySelectorAll: () => els });
function memory() { const m = new Map(); return { m, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; }

test("what's carried: typed free text only; never a password, a one-time code, a data-no-keep box, an empty box or a checkbox", () => {
  assert.equal(carries(box({ value: "half a reply" })), true);
  assert.equal(carries(box({ tag: "input", value: "office" })), true);
  assert.equal(carries(box({ tag: "input", type: "url", value: "https://x" })), true);
  assert.equal(carries(box({ tag: "input", type: "password", value: "tskey-auth-1" })), false);
  assert.equal(carries(box({ tag: "input", auto: "one-time-code", value: "123456" })), false);
  assert.equal(carries(box({ value: "x", noKeep: true })), false);
  assert.equal(carries(box({ value: "   " })), false);
  assert.equal(carries(box({ tag: "input", type: "checkbox", value: "on" })), false);
});

test("Reload carries the typed boxes to the same boxes: by card, label and order; never over a box that already has words; once", () => {
  const before = page([box({ label: "Add a note to this request", scope: "q-1", value: "note for one" }), box({ label: "Add a note to this request", scope: "q-2", value: "note for two" }),
    box({ label: "Message", value: "" }), box({ tag: "input", type: "password", label: "Paste", value: "secret" })]);
  const storage = memory(); let reloaded = 0;
  reloadKeepingTyped({ root: before, storage, location: { pathname: "/needs", search: "?open=q-1", reload: () => { reloaded++; } }, now: 1000 });
  assert.equal(reloaded, 1);
  const carry = JSON.parse(storage.getItem(CARRY_KEY));
  assert.equal(carry.path, "/needs?open=q-1");
  assert.deepEqual(carry.items, [{ key: "q-1|Add a note to this request#0", value: "note for one" }, { key: "q-2|Add a note to this request#0", value: "note for two" }], "the password never leaves");
  // After the reload the cards draw in the other order, and q-2's box is drawn later.
  const one = box({ label: "Add a note to this request", scope: "q-1" });
  const after = page([one]);
  let fire = null, stopped = 0;
  const left = resumeCarry({ root: after, storage, path: "/needs?open=q-1", now: 2000, observe: (fn) => { fire = fn; return () => { stopped++; }; }, setTimer: () => {} });
  assert.equal(one.value, "note for one"); assert.deepEqual(one.events, ["input"], "the box's own draft keeper hears it");
  assert.equal(left.length, 1, "q-2 isn't drawn yet");
  assert.equal(storage.getItem(CARRY_KEY), null, "taken once");
  const two = box({ label: "Add a note to this request", scope: "q-2", value: "typed since" });
  after.els.unshift(two); fire();
  assert.equal(two.value, "typed since", "a box with words is never overwritten");
  assert.equal(stopped, 1, "nothing left to put back: it stops watching");
});

test("the carry is for this page and fresh only: another address, an old carry or a broken one puts nothing back", () => {
  const storage = memory(), b = box({ label: "Message" });
  storage.setItem(CARRY_KEY, JSON.stringify({ path: "/needs", at: 0, items: [{ key: "|Message#0", value: "x" }] }));
  assert.deepEqual(resumeCarry({ root: page([b]), storage, path: "/agents", now: 10 }), []); assert.equal(b.value, "");
  storage.setItem(CARRY_KEY, JSON.stringify({ path: "/needs", at: 0, items: [{ key: "|Message#0", value: "x" }] }));
  assert.deepEqual(resumeCarry({ root: page([b]), storage, path: "/needs", now: 10 * 60_000 }), []); assert.equal(b.value, "");
  storage.setItem(CARRY_KEY, "{not json"); assert.deepEqual(resumeCarry({ root: page([b]), storage, path: "/needs", now: 10 }), []);
  assert.equal(storage.getItem(CARRY_KEY), null);
  assert.deepEqual(typedBoxes(page([box({ label: "A" }), box({ label: "A" })])).map((x) => x.key), ["|A#0", "|A#1"]);
  assert.deepEqual(restoreTyped(page([]), [{ key: "|A#0", value: "x" }]), [{ key: "|A#0", value: "x" }]);
  const snap = snapshotTyped(page([box({ label: "A", value: "x".repeat(150_000) }), box({ label: "B", value: "y".repeat(60_000) })]), "/", 0);
  assert.equal(snap.items.length, 1, "a bounded carry (sessionStorage is small)");
});

test("the shell: one band in place (away, then updated with Reload), the watcher fed by ctx.api, the carry resumed after the first draw", () => {
  const src = readFileSync(new URL("../web/shell/app.mjs", import.meta.url), "utf8");
  assert.match(src, /onReach\(\(status\) => upd\.noteAnswer\(status\)\)/);
  assert.match(src, /upd\.start\(S\.info\)/);
  assert.match(src, /data-update-reload/);
  assert.match(src, /\$\{wipBand\(\)\}\$\{updateBand\(\)\}<div class="vmain"/, "drawn when the shell is first built too )");
  assert.match(src, /upd\.recheck\(\)\.then\(\(\) => \{\n\s+if \(upd\.state !== "updated"\) return;\n\s+if \(upd\.carries\) reloadKeepingTyped\(\{[^}]*\}\); else location\.reload\(\);/,
    "asked afresh, then a carry only into a version that takes it");
  assert.ok(src.indexOf("resumeCarry({") > src.indexOf("\nrender();"), "after the first draw");
  assert.match(UPDATE_WORDS.away, /stays on this page/); assert.match(UPDATE_WORDS.updated, /What you've typed on this page comes with you\./, "never promises a note left on another card");
});

test("a box's own data-keep names its card (Needs you's open card): two cards' Ask notes go back to their own cards, also when drawn later", () => {
  // Needs you draws one card at a time, and its boxes sit in no card element: data-keep on each box carries the card's key.
  const a1 = box({ label: "Ask workshop-lead…", keep: "card-1", value: "note one" }), a2 = box({ label: "Ask workshop-lead…", keep: "card-2", value: "note two" });
  const items = snapshotTyped(page([a1, a2]), "/needs", 1).items;
  // After the reload card 2 is drawn alone, first: its note goes back into it, never card 1's.
  const b2 = box({ label: "Ask workshop-lead…", keep: "card-2" });
  const left = restoreTyped(page([b2]), items);
  assert.equal(b2.value, "note two"); assert.deepEqual(left.map((x) => x.value), ["note one"]);
  const b1 = box({ label: "Ask workshop-lead…", keep: "card-1" }); restoreTyped(page([b1]), left); assert.equal(b1.value, "note one");
});

test("resumeCarry keeps waiting for a box drawn later, for as long as the carry is fresh (a box opened a minute after the reload)", () => {
  const store = new Map(), storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
  storage.setItem(CARRY_KEY, JSON.stringify({ path: "/needs", at: 1_000, items: [{ key: "card-2|Ask workshop-lead…#0", value: "note two" }] }));
  const boxes = []; let fire = null, waited = null;
  const left = resumeCarry({ root: page(boxes), storage, path: "/needs", now: 2_000, observe: (fn) => { fire = fn; return () => { fire = null; }; },
    setTimer: (fn, ms) => { waited = ms; } });
  assert.equal(left.length, 1);
  assert.ok(waited > 60_000, `waits for the carry's fresh window, not 20 s (waited ${waited} ms)`);
  const late = box({ label: "Ask workshop-lead…", keep: "card-2" }); boxes.push(late); fire();
  assert.equal(late.value, "note two"); assert.equal(fire, null, "it stops once every word is back");
});

// A page already saying "updated" lived through a bad update and its rollback (the server away, then back on
// another build), and kept offering Reload into the outage; and a rollback to a Studio without the carry lost an Ask note while the band
// promised it.
test("after 'updated' it keeps watching: away (no Reload) while unreached, then the version afresh, with that version's own carry answer", async () => {
  const t = timers(); let answer = { ...v2, carry: 1 }; const seen = [];
  const v3 = { uiVersion: "0.3.9", uiCommit: "0ldb1d00" };   // an older Studio: says nothing about carrying
  const w = updateWatch({ readInfo: async () => answer, setTimer: t.setTimer, clearTimer: t.clearTimer });
  w.events.addEventListener("change", () => seen.push(`${w.state}${w.state === "updated" ? (w.carries ? "+carry" : "-carry") : ""}`));
  w.start(v1);
  await t.fire(); assert.equal(w.state, "updated"); assert.equal(w.carries, true);
  w.noteAnswer(0); assert.equal(w.state, "away", "a Reload now would land on an error page: the band says away, with no Reload");
  assert.deepEqual(t.q.map((x) => x.ms), [AWAY_CHECK_MS]);
  answer = away; await t.fire(); assert.equal(w.state, "away");
  answer = { ...v2, carry: 1 }; await t.fire(); assert.equal(w.state, "updated", "the same new version: updated again"); assert.equal(w.carries, true);
  w.noteAnswer(0); answer = v3; await t.fire();
  assert.equal(w.state, "updated", "a third version"); assert.equal(w.carries, false, "its own answer: it can't bring typed words back");
  answer = { ok: false, status: 502, unreached: true }; await t.fire(); assert.equal(w.state, "away", "a gateway answering for it is away too");
  answer = v1; await t.fire(); assert.equal(w.state, "ok", "back on this page's own version: nothing to reload");
  assert.deepEqual(seen, ["updated+carry", "away", "updated+carry", "away", "updated-carry", "away", "ok"]);
});

test("carriesTyped: only a Studio that says carry; the band's words for each", () => {
  assert.equal(carriesTyped({ ...v2, carry: 1 }), true);
  for (const x of [v2, { ...v2, carry: 0 }, { ok: false, status: 0 }, null, { carry: "x" }]) assert.equal(carriesTyped(x), false, JSON.stringify(x));
  assert.match(UPDATE_WORDS.updatedNoCarry, /Copy anything you're typing first/);
  assert.doesNotMatch(UPDATE_WORDS.updatedNoCarry, /comes with you/);
});

test("an answer with no version keeps 'updated'; recheck asks now, replacing the scheduled check", async () => {
  const t = timers(); let answer = { ...v2, carry: 1 };
  const w = updateWatch({ readInfo: async () => answer, setTimer: t.setTimer, clearTimer: t.clearTimer });
  w.start(v1); await t.fire(); assert.equal(w.state, "updated");
  answer = { ok: false, status: 403, why: "Sign in again." }; await t.fire(); assert.equal(w.state, "updated", "the server's there, its build unsaid");
  assert.equal(t.q.length, 1);
  answer = { uiVersion: "0.3.9", uiCommit: "0ldb1d00" }; await w.recheck();
  assert.equal(w.state, "updated"); assert.equal(w.carries, false, "the carry answer is the version's now, not a minute old");
  assert.equal(t.q.length, 1, "one check scheduled, not two");
  answer = v1; await w.recheck(); assert.equal(w.state, "ok", "changed back meanwhile: no reload");
});

// A turn-on restarts Studio for a few seconds. Core says so on its event stream a moment before Studio
// stops (studio.app_turning_on), so every open page says what it is instead of "isn't answering", and offers the app once it's back.
test("turningOf: Core's word that a turn-on is about to restart Studio, as {id, name}; anything else is null", () => {
  assert.deepEqual(turningOf({ type: "studio.app_turning_on", id: "observatory", name: "Observatory", seq: 9 }), { id: "observatory", name: "Observatory" });
  for (const e of [null, {}, { type: "queue.created", id: "x", name: "X" }, { type: "studio.app_turning_on", id: "../x", name: "X" },
    { type: "studio.app_turning_on", id: "observatory", name: "" }, { type: "studio.app_turning_on", id: "observatory", name: 7 },
    { type: "studio.app_turning_on", id: "observatory", name: "x".repeat(81) }]) assert.equal(turningOf(e), null, JSON.stringify(e));
});

test("bandOf: restarting words while away just after a turn-on; the plain away words otherwise; 'is on' with Open once it's back", () => {
  const now = 1_000_000, turning = { id: "observatory", name: "Observatory", at: now - 2_000 }, added = { id: "observatory", name: "Observatory" };
  assert.equal(bandOf({ state: "ok", now }), null);
  assert.deepEqual(bandOf({ state: "away", turning, now }), { tone: "warn", text: "Studio is restarting to add Observatory. It's back in a few seconds." });
  assert.equal(TURN_ON_WORDS.restarting("Observatory"), "Studio is restarting to add Observatory. It's back in a few seconds.");
  // Long after the notice, a page that can't reach Studio says only what it knows.
  assert.deepEqual(bandOf({ state: "away", turning: { ...turning, at: now - TURNING_FRESH_MS }, now }), { tone: "warn", text: UPDATE_WORDS.away });
  assert.deepEqual(bandOf({ state: "away", now }), { tone: "warn", text: UPDATE_WORDS.away });
  assert.deepEqual(bandOf({ state: "updated", carries: true, now }), { tone: "accent", text: UPDATE_WORDS.updated, reload: true });
  assert.deepEqual(bandOf({ state: "updated", carries: false, added, now }), { tone: "accent", text: UPDATE_WORDS.updatedNoCarry, reload: true }, "a new version's Reload comes first");
  assert.deepEqual(bandOf({ state: "ok", added, now }), { tone: "accent", text: "Observatory is on.", open: added });
  assert.equal(TURN_ON_WORDS.open("Observatory"), "Open Observatory");
});

test("the watcher: expectAway (Core said Studio is about to restart) is away at once and checks again soon", async () => {
  const t = timers(); let answer = v1;
  const w = updateWatch({ readInfo: async () => answer, setTimer: t.setTimer, clearTimer: t.clearTimer });
  w.start(v1);
  w.expectAway();
  assert.equal(w.state, "away");
  assert.deepEqual(t.q.map((x) => x.ms), [AWAY_CHECK_MS]);
  answer = away; await t.fire(); assert.equal(w.state, "away", "down for the restart");
  answer = v1; await t.fire(); assert.equal(w.state, "ok", "back on the same version: nothing to reload");
});

test("the shell: it hears Core's turn-on word on the page's one live client, says it in the one band, and offers the app once Apps lists it", () => {
  const src = readFileSync(new URL("../web/shell/app.mjs", import.meta.url), "utf8");
  assert.match(src, /import \{ liveClient \} from "\.\.\/live\.mjs";/);
  assert.match(src, /turningOf\(e\)/);
  assert.match(src, /upd\.expectAway\(\)/);
  assert.match(src, /bandOf\(\{ state: upd\.state, carries: upd\.carries, turning: turnOn\.turning, added: turnOn\.added, now: Date\.now\(\) \}\)/);
  assert.match(src, /api\("\/api\/studio\/apps"\)/, "it's offered only once Apps lists it");
  assert.match(src, /data-turned-open/); assert.match(src, /data-turned-dismiss/);
});

// Back after a turn-on's restart, Apps may not list the app on its first answer (its
// studio.json read can fall back). Ask again a few times, a moment apart, while that turn-on is still the one tracked.
test("watchAdded: asks Apps until it lists the app, a few times at most, and only while the same turn-on is tracked", async () => {
  const { watchAdded, ADDED_TRIES, ADDED_RETRY_MS } = await import("../web/shell/update.mjs");
  const t = { id: "files", name: "Files", at: 0 };
  const run = async (answers, current = () => true) => {
    const waits = [], done = [], asked = [];
    let i = 0;
    const list = async () => { asked.push(i); const a = answers[Math.min(i++, answers.length - 1)]; if (a instanceof Error) throw a; return a; };
    const wait = (f, ms) => { waits.push(ms); queueMicrotask(f); };
    await watchAdded({ t, current, list, done: (x) => done.push(x), wait });
    for (let k = 0; k < 20; k++) await new Promise((r) => setTimeout(r, 0));
    return { waits, done, asked: asked.length };
  };
  const listed = { apps: [{ id: "files" }] }, not = { apps: [{ id: "writing" }] };
  const later = await run([not, new Error("down"), listed]);
  assert.deepEqual([later.asked, later.done, later.waits], [3, [t], [ADDED_RETRY_MS, ADDED_RETRY_MS]], "listed on the third ask: offered once");
  const never = await run([not]);
  assert.deepEqual([never.asked, never.done.length], [ADDED_TRIES, 0], "never listed: it stops asking");
  let tracked = true;
  const gone = await run([not], () => { const was = tracked; tracked = false; return was; });
  assert.deepEqual([gone.asked, gone.done.length], [2, 0], "another turn-on, or Studio away again: it stops");
});

// While Studio stays away the watcher says nothing more, so the band redraws itself
// when the restart's words go stale, replacing that timer for each new turn-on.
test("the shell: the restart's words are redrawn at their deadline, and Apps is asked through watchAdded", () => {
  const src = readFileSync(new URL("../web/shell/app.mjs", import.meta.url), "utf8");
  assert.match(src, /clearTimeout\(turnOn\.expires\); turnOn\.expires = setTimeout\(drawUpdate, TURNING_FRESH_MS\);/);
  assert.match(src, /watchAdded\(\{ t, current: \(x\) => turnOn\.turning === x && upd\.state === "ok", list: \(\) => api\("\/api\/studio\/apps"\),/);
  // An answer before the restart (ok, the same version) and a page already on the app's URL don't end the restart: the restart's words
  // and the later offer stay until Apps lists the app (watchAdded's done), and only then does a page already on it skip the offer.
  assert.doesNotMatch(src, /turnOn\.turning && upd\.state === "ok" && onAppPage\(turnOn\.turning\.id\)\) turnOn\.turning = null/);
  assert.match(src, /done: \(x\) => \{ turnOn\.turning = null; turnOn\.added = onAppPage\(x\.id\) \? null : \{ id: x\.id, name: x\.name \}; drawUpdate\(\); \} \}\);/);
});
