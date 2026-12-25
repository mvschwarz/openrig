// Work's library pages: each line a row with its label, its words, its source and "Not right?" (a real button with aria-expanded); a chat
// opens its link (↗), a Code session opens beside the page ("See the session", no ↗); the first pass's progress line, and never an empty
// first look. "Not right?" holds each correction about 5 seconds so Undo is real, and a held one still goes when the page closes. The
// drawer's model of a session read. Templates are read as HTML (tpl-string.mjs); Studio teaches its mission and slice terms.
import test from "node:test";
import assert from "node:assert/strict";
import { toHtml } from "./browser/tpl-string.mjs";
import { makeRouter } from "../web/shell/router.mjs";
import work from "../web/places/work/index.mjs";
import { LWORDS, OPERATOR, chatsTpl, plainTitle, progressWords, progressState, nextCheckWords, progressTpl, firstLookTpl, countsWords, sourceTpl, rowsTpl, correctionBody, holdQueue, outcomeOf, toastWords, canRetry, sessionModel, sessionTpl, libraryHome, libraryMission } from "../web/places/work/library.mjs";
import { citedLine } from "../server/places/lib/planproof.mjs";

const R = makeRouter([work]);
const ctx = { href: R.href, api: async () => ({ ok: true }), go: () => {} };
const CHAT = "Deck review · Claude chat · Dec 10 · https://claude.ai/chat/abc";
const SESSION = "Code session in ~/projects/site · Dec 9 · session:/home/me/.claude/projects/-site/a1.jsonl#2048";
const cited = { done: [citedLine(`Logo direction picked (blue mark). — ${CHAT}`)], open: [citedLine(`Client deck, slides 6-9. — ${SESSION} (inferred)`)], next: [citedLine(`Send the deck by Friday. — ${CHAT}`)] };
const INTERNAL = /\b(seat|queue|row)s?\b/i;
const words = (h) => h.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");

test("the progress line while reading, 'starting' before, nothing once read; never an empty first look", () => {
  assert.equal(progressWords({ read: 12, total: 48, reading: true }), "Your Operator is reading your sessions: 12 of 48 so far. New items appear here as it goes.");
  assert.equal(progressWords({ notStarted: true }), LWORDS.starting);
  assert.equal(progressWords({ read: 48, total: 48, reading: false }), "");
  assert.equal(toHtml(progressTpl({ read: 48, total: 48, reading: false })), "");
  assert.match(toHtml(firstLookTpl({ notStarted: true })), /Your Operator is starting\. Your first missions appear here in a minute\./);
  const reading = toHtml(firstLookTpl({ read: 3, total: 48, reading: true }));
  assert.match(reading, /3 of 48 so far/); assert.match(reading, /Your first missions appear here in a minute\./);
  assert.match(toHtml(firstLookTpl({ read: 48, total: 48, reading: false })), /No missions yet\./);
  assert.match(toHtml(firstLookTpl(null)), /No missions yet\./, "a status with other words still says something");
});

test("'Your Operator is starting' shows only on the empty first look, never next to projects already filed", () => {
  assert.match(toHtml(firstLookTpl({ notStarted: true })), /Your Operator is starting/);
  assert.equal(toHtml(progressTpl({ notStarted: true })), "", "over filed projects: no starting line");
  assert.equal(progressWords({ notStarted: true }, { firstLook: false }), "");
  assert.match(toHtml(progressTpl({ read: 3, total: 48, reading: true })), /3 of 48 so far/, "the reading line still shows over projects");
  let out = ""; const draw = (_el, t) => { out = toHtml(t); };
  const lib = { status: { notStarted: true }, projects: [{ id: "deck", title: "Mission — Client deck" }], name: "Claude work" };
  libraryHome({}, { project: "mine" }, { items: [] }, { ok: true, title: "Claude work", library: lib, missions: [{ id: "deck", ok: true, title: "Mission — Client deck", workshape: "sdlc", slices: [] }] }, ctx, draw);
  assert.match(out, /<b>Client deck<\/b>/); assert.doesNotMatch(out, /Your Operator is starting/, "the library's page with a project filed");
  libraryMission({}, { mission: "deck", project: "mine" }, { items: [] }, { ok: true, mission: { id: "deck", folderKey: "deck", project: "mine", title: "Mission — Client deck", library: lib },
    slices: [], items: [] }, ctx, draw);
  assert.match(out, /Client deck/); assert.doesNotMatch(out, /Your Operator is starting/, "a project's own page");
});

test("titles and counts as the person reads them", () => {
  assert.equal(plainTitle("Mission — Client deck"), "Client deck");
  assert.equal(plainTitle("Slice 01 — Slides"), "Slides");
  assert.equal(plainTitle("Client deck"), "Client deck");
  assert.equal(countsWords([{ cited: { done: 2, open: 3, next: 1 } }, { cited: { done: [1], open: [], next: [] } }]), "3 open · 1 next · 3 done");
  assert.equal(countsWords([]), "");
});

test("a chat source is its link with ↗; a Code session is 'See the session', a plain link into the drawer with no ↗", () => {
  const r = { mission: "deck", project: "mine" };
  const chat = toHtml(sourceTpl(cited.done[0].sources[0], ctx, r));
  assert.match(chat, /<a class="or-link" href="https:\/\/claude\.ai\/chat\/abc" target="_blank" rel="noopener noreferrer">From Deck review · Claude chat · Dec 10 ↗<\/a>/);
  const s = toHtml(sourceTpl(cited.open[0].sources[0], ctx, r));
  assert.match(s, /From a Code session in ~\/projects\/site · Dec 9 · <a class="or-link" data-session-link href="([^"]+)">See the session<\/a>/);
  assert.ok(!s.includes("↗"));
  const href = /href="([^"]+)"/.exec(s)[1].replace(/&amp;/g, "&");
  assert.deepEqual(R.parse(`http://studio.local${href}`).peek, { kind: "session", ref: "/home/me/.claude/projects/-site/a1.jsonl#2048" }, "the same page, with the session beside it");
  assert.equal(R.parse(`http://studio.local${href}`).route.mission, "deck");
});

test("each line is one row: its label, its words, its source and a real 'Not right?' button; an inferred line isn't marked", () => {
  const base = { ctx, r: { mission: "deck", project: "mine" }, ui: { open: null, mode: null, text: "" }, act: {}, projects: [], mission: "deck", keys: [] };
  const h = toHtml(rowsTpl(cited, base, "01-slides"));
  assert.deepEqual([...h.matchAll(/data-section="(\w+)"/g)].map((m) => m[1]), ["done", "open", "next"]);
  assert.deepEqual([...h.matchAll(/lib-lab (\w+)">(\w+)</g)].map((m) => m[2]), ["Done", "Open", "Next"]);
  assert.equal((h.match(/<button class="or-act lib-nr" type="button" data-nr="[^"]+" aria-expanded="false" aria-controls="lib-nr-\d+">Not right\?<\/button>/g) ?? []).length, 3);
  assert.equal(cited.open[0].inferred, true, "read as inferred");
  assert.doesNotMatch(words(h), /inferred|best guess/i, "never shown: Not right? puts a wrong guess right");
  assert.doesNotMatch(words(h), INTERNAL);
  assert.match(toHtml(rowsTpl({ done: [], open: [], next: [] }, base, "x")), /Nothing filed here yet\./);
});

test("Not right? open: four choices; Wrong project lists the library's other projects; Edit is inline", () => {
  const base = (ui) => ({ ctx, r: {}, ui, act: {}, projects: [{ id: "deck", title: "Mission — Client deck" }, { id: "site", title: "Mission — Portfolio site" }], mission: "deck", keys: [] });
  const open = toHtml(rowsTpl({ done: [], open: cited.open, next: [] }, base({ open: "01-slides/open/0", mode: null, text: "" }), "01-slides"));
  assert.match(open, /aria-expanded="true" aria-controls="lib-nr-1"/);
  assert.match(open, /<div class="lib-menu " id="lib-nr-1" role="menu" aria-label="Not right\?">/);
  assert.deepEqual([...open.matchAll(/role="menuitem">([^<]+)</g)].map((m) => m[1]), ["Already done", "Not mine", "Wrong project", "Edit"]);
  const pick = toHtml(rowsTpl({ done: [], open: cited.open, next: [] }, base({ open: "01-slides/open/0", mode: "pick", text: "" }), "01-slides"));
  assert.deepEqual([...pick.matchAll(/role="menuitem">([^<]+)</g)].map((m) => m[1]), ["Portfolio site"], "the other projects, not this one");
  const edit = toHtml(rowsTpl({ done: [], open: cited.open, next: [] }, base({ open: "01-slides/open/0", mode: "edit", text: "x" }), "01-slides"));
  assert.match(edit, /<input class="lib-edit" type="text" maxlength="1000"/);
  assert.match(edit, />Save<\/button>/); assert.match(edit, />Cancel<\/button>/);
  assert.doesNotMatch(words(open + pick + edit), INTERNAL);
});

test("the correction sent: the line exactly as filed and the choice, with the new words or project only when chosen", () => {
  const line = cited.open[0];
  assert.deepEqual(correctionBody({ project: "mine", mission: "deck", slice: "01-slides", line, choice: "done" }),
    { project: "mine", mission: "deck", slice: "01-slides", line: line.raw, choice: "done" });
  assert.equal(correctionBody({ project: "mine", mission: "deck", slice: "s", line, choice: "edit", text: "New words" }).text, "New words");
  assert.equal(correctionBody({ project: "mine", mission: "deck", slice: "s", line, choice: "wrongProject", to: "site" }).to, "site");
  assert.equal("text" in correctionBody({ project: "mine", mission: "deck", slice: "s", line, choice: "done", text: "x" }), false);
});

/** A clock the test moves. */
function clock() {
  let now = 0, n = 0; const timers = new Map();
  return { setTimer: (f, ms) => { const id = ++n; timers.set(id, { f, at: now + ms }); return id; }, clearTimer: (id) => timers.delete(id),
    advance(ms) { now += ms; for (const [id, t] of [...timers]) if (t.at <= now) { timers.delete(id); t.f(); } } };
}
test("Undo is real: a correction waits about 5 seconds; Undo inside that sends nothing; after it, it's sent once", async () => {
  const c = clock(), sent = [], events = [];
  const q = holdQueue({ send: async (x, o) => { sent.push([x, o]); return { ok: true, outcome: "sent", id: "qitem-1" }; }, setTimer: c.setTimer, clearTimer: c.clearTimer, onChange: (e) => events.push(e.state) });
  const a = q.hold("A");
  c.advance(4900); assert.equal(sent.length, 0, "still held at 4.9 s");
  assert.equal(q.undo(a), true); c.advance(10_000);
  assert.equal(sent.length, 0, "undone: nothing sent, ever");
  assert.equal(q.undo(a), false, "an undo after it's gone does nothing");
  q.hold("B"); c.advance(5000); await Promise.resolve(); await Promise.resolve();
  assert.deepEqual(sent, [["B", {}]]);
  c.advance(60_000); assert.equal(sent.length, 1, "sent once");
  assert.deepEqual(events, ["held", "undone", "held", "sending", "sent"]);
});

test("Not right's result is truthful: 'Got it' only once the Operator's queue took it; no Operator, refused and unknown each said, and Try again only after refused", async () => {
  // The host's four answers (server/places/library.mjs), as ctx.api returns them, plus what reaches the page with no answer at all.
  const ANSWERS = {
    accepted: { ok: true, outcome: "sent", id: "qitem-20261215180000-aaaaaaaa" },
    noOperator: { ok: false, status: 409, outcome: "noOperator", why: "Studio can't find your Operator on this machine, so the correction wasn't sent." },
    refused: { ok: false, status: 400, outcome: "refused", why: "Your Operator didn't take the correction. Try again." },
    unknown: { ok: false, outcome: "unknown", why: "Studio couldn't confirm the correction was sent. Check the thread's work before sending it again." },
  };
  const NO_ANSWER = [{ ok: false, status: 0, why: "This machine isn't answering." }, { ok: false, status: 502, unreached: true, why: "x" }, { ok: true },
    { ok: true, outcome: "sent" }];   // "sent" without the Operator's row id doesn't say it was taken
  ANSWERS.notSent = { ok: false, status: 409, outcome: "notSent", why: "That line has changed since the page was drawn. Reload the page and try again." };
  for (const [want, answer] of [...Object.entries(ANSWERS), ...NO_ANSWER.map((a) => ["unknown", a])]) {
    assert.equal(outcomeOf(answer), want, JSON.stringify(answer));
    const c = clock(), events = [];
    const q = holdQueue({ send: async () => answer, setTimer: c.setTimer, clearTimer: c.clearTimer, onChange: (e) => events.push(e) });
    q.hold("A");
    // Held for Undo and on its way: never success words.
    assert.equal(toastWords(events[0]), LWORDS.held); assert.notEqual(toastWords(events[0]), LWORDS.gotIt);
    c.advance(5000); assert.equal(toastWords(events[1]), LWORDS.sending);
    await Promise.resolve(); await Promise.resolve();
    const end = events.at(-1), outcome = end.state === "failed" ? outcomeOf(end.result) : "accepted";
    assert.equal(end.state, want === "accepted" ? "sent" : "failed", JSON.stringify(answer));
    const words = toastWords({ state: end.state, outcome, why: end.result?.why });
    if (want === "accepted") assert.equal(words, LWORDS.gotIt);
    else assert.notEqual(words, LWORDS.gotIt);
    if (want === "noOperator") assert.match(words, /can't find your Operator/);
    if (want === "refused") assert.match(words, /didn't take the correction/);
    if (want === "notSent") assert.match(words, /changed since the page was drawn/);
    if (want === "unknown") assert.equal(words, LWORDS.unknown, "an answer that doesn't say is said as unknown, never the transport's words");
    assert.equal(canRetry(outcome), want === "refused", `Try again only after Core refused it (${want})`);
  }
  // Without the host's words, each says its own: a refusal never reads as "couldn't confirm" beside a Try again.
  assert.equal(toastWords({ state: "failed", outcome: "refused" }), LWORDS.refused);
  assert.equal(toastWords({ state: "failed", outcome: "notSent" }), LWORDS.notSent);
});

test("a correction is still sent when the person leaves during Undo: the page closing sends what's held at once, kept alive", async () => {
  const c = clock(), sent = [];
  const q = holdQueue({ send: async (x, o) => { sent.push([x, o]); return { ok: true, outcome: "sent", id: "qitem-1" }; }, setTimer: c.setTimer, clearTimer: c.clearTimer });
  q.hold("A"); q.hold("B");
  await q.flush();
  assert.deepEqual(sent, [["A", { keepalive: true }], ["B", { keepalive: true }]]);
  c.advance(10_000); assert.equal(sent.length, 2, "never twice");
  const failing = holdQueue({ send: async () => { throw new Error("offline"); }, setTimer: c.setTimer, clearTimer: c.clearTimer, onChange: (e) => { if (e.state === "failed") sent.push(e.result); } });
  failing.hold("C"); c.advance(5000); await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(sent.at(-1), { ok: false, outcome: "unknown" }, "a send that couldn't be made is said, never taken as sent");
});

test("the session drawer's model: its folder and date as the title, You and Claude, the cited part marked, Show more and the path to copy", () => {
  const v = sessionModel({ ok: true, folder: "~/projects/site", at: "2026-12-09T10:06:00Z", path: "/home/me/.claude/projects/-site/a1.jsonl", more: true,
    messages: [{ who: "you", at: "2026-12-09T10:00:00Z", text: "First ask" }, { who: "claude", at: null, text: "An answer" }, { who: "you", at: "2026-12-09T10:06:00Z", text: "The cited ask", cited: true }] });
  assert.equal(v.ok, true);
  assert.match(v.title, /^~\/projects\/site · \w{3} \d{1,2}$|^~\/projects\/site · \d{1,2} \w{3}$/);
  assert.deepEqual(v.messages.map((m) => [m.who, m.cited]), [["You", false], ["Claude", false], ["You", true]]);
  const h = toHtml(sessionTpl(v, () => {}));
  assert.match(h, /<li class="lib-msg you cited" data-cited="">/);
  assert.match(h, /<span class="or-sr"> · The cited part<\/span>/);
  assert.match(h, />Show more<\/button>/);
  assert.match(h, /<\/ol><p class="lib-sessline"><button class="or-link lib-linkbtn" type="button" data-more>Show more<\/button><\/p><p class="lib-sessline"><button class="or-link lib-linkbtn" type="button" data-copy-path aria-live="polite">Copy the session's path<\/button><\/p>/,
    "Show more under the last message, then the path to copy: both real buttons drawn as links");
  assert.match(toHtml(sessionTpl(v, () => {}, { copied: "Copied" })), /data-copy-path aria-live="polite">Copied<\/button>/, "after a click it reads Copied");
  assert.doesNotMatch(toHtml(sessionTpl({ ...v, more: false }, () => {})), /Show more/);
  const bad = sessionModel({ ok: false, why: "That session isn't on this machine any more." });
  assert.match(toHtml(sessionTpl(bad, () => {})), /That session isn't on this machine any more\./);
});

test("the pages: the library lists its projects with their counts; a project shows each thread's rows; Studio uses Mission for the kind and keeps operational terms out", () => {
  let out = null; const draw = (_el, t) => { out = toHtml(t); };
  const lib = { status: { read: 12, total: 48, reading: true }, projects: [{ id: "deck", title: "Mission — Client deck" }], name: "Claude work" };
  libraryHome({}, { project: "mine" }, { items: [] }, { ok: true, title: "Claude work", library: lib, missions: [{ id: "deck", ok: true, title: "Mission — Client deck", workshape: "sdlc", slices: [{ key: "01-slides", cited: { done: 1, open: 2, next: 0 } }] }] }, ctx, draw);
  assert.match(out, /<div class="v2-headtext"><h1 class="v2-title">Claude work<\/h1><\/div>/, "the library's own page: its name, no kind label");
  assert.match(out, /<\/h1><\/div><details class="wk-teach"[^>]*><summary>What's a mission\?<\/summary><p>Each mission is one piece of your work, like Client deck\. Its slices hold what's done, what's open and what's next\.<\/p><\/details>/, "the same first-visit teaching control sits just below the library title");
  assert.match(out, /12 of 48 so far/);
  assert.match(out, /<b>Client deck<\/b>/); assert.match(out, /2 open · 1 done/);
  assert.doesNotMatch(words(out), INTERNAL);
  libraryHome({}, { project: "mine" }, { items: [] }, { ok: true, title: "Claude work", library: { status: { notStarted: true }, projects: [] }, missions: [] }, ctx, draw);
  assert.match(out, /<h1 class="v2-title">Missions<\/h1><\/div><details class="wk-teach"[\s\S]*?<p class="lib-progress"[^>]*>.*Your Operator is starting/, "the empty state: Missions and its explanation over the starting line");
  assert.match(out, /Your Operator is starting\. Your first missions appear here in a minute\./, "the first look before any project");
  libraryMission({}, { mission: "deck", project: "mine" }, { items: [] }, { ok: true, mission: { id: "deck", folderKey: "deck", project: "mine", title: "Mission — Client deck", intent: "The deck.", library: lib },
    slices: [{ key: "01-slides", title: "Slice 01 — Slides", cited }], items: [] }, ctx, draw);
  assert.match(out, /<h1 class="v2-title">Client deck<\/h1>/);
  assert.match(out, /<h2 class="lib-h2"><a href="\/work\/slice\/01-slides\?project=mine&amp;mission=deck&amp;folder=1">Slides<\/a><\/h2>/);
  assert.equal((out.match(/class="lib-row"/g) ?? []).length, 3);
  assert.match(out, /<a href="\/work\/project\/mine">Claude work<\/a>/, "the crumb names the library as Work names the project");
  assert.match(out, /<p class="v2-kicker">Mission<\/p><h1 class="v2-title">Client deck<\/h1>/);
  assert.equal(LWORDS.home, "Missions", "the empty title is one constant");
  assert.doesNotMatch(words(out), INTERNAL);
});

test("the chats line, once a project exists: the ask on a network, how to join one off it, nothing when Studio can't tell", () => {
  let out = null; const draw = (_el, t) => { out = toHtml(t); };
  const offer = (o) => (out.match(/data-chats-offer/g) ?? []).length;
  const lib = (x = {}) => ({ status: { read: 48, total: 48, reading: false }, projects: [{ id: "deck", title: "Client deck" }], name: "Claude work", ...x });
  const listed = (library, missions) => ({ ok: true, title: "Claude work", library, missions });
  const deck = [{ id: "deck", ok: true, title: "Mission — Client deck", workshape: "sdlc", slices: [] }];
  libraryHome({}, { project: "mine" }, { items: [] }, listed(lib({ chats: "ask" }), deck), ctx, draw);
  assert.equal(offer(), 1, "the library's page, with a project, on a network");
  assert.ok(out.includes(`<p class="lib-offer" data-chats-offer="ask">${LWORDS.chats}</p>`));
  assert.match(LWORDS.chats, /^Add your Claude chats too: in any chat, ask \u201cWho\u2019s on my OpenRig network\?\u201d$/);
  libraryHome({}, { project: "mine" }, { items: [] }, listed(lib({ chats: "join" }), deck), ctx, draw);
  assert.ok(out.includes(`<p class="lib-offer" data-chats-offer="join">${LWORDS.chatsJoin}</p>`), "off a network: how to join first");
  assert.equal(LWORDS.chatsJoin, "To bring your chats in too, put this computer on your OpenRig network: on app.openrig.ai, Add a location, then Connect a computer you run.");
  assert.ok(!out.includes("Who\u2019s on my OpenRig network"), "never the ask off a network");
  libraryMission({}, { mission: "deck", project: "mine" }, { items: [] }, { ok: true, mission: { id: "deck", folderKey: "deck", project: "mine", title: "Mission — Client deck", library: lib({ chats: "ask" }) },
    slices: [{ key: "01-slides", title: "Slice 01 — Slides", cited }], items: [] }, ctx, draw);
  assert.equal(offer(), 1, "a project's page");
  assert.ok(out.indexOf("data-chats-offer") < out.indexOf("v2-title"), "where the progress line is or would be, above the title");
  libraryHome({}, { project: "mine" }, { items: [] }, listed(lib({ chats: "ask" }), []), ctx, draw);
  assert.equal(offer(), 0, "no project yet");
  libraryHome({}, { project: "mine" }, { items: [] }, listed(lib(), deck), ctx, draw);
  assert.equal(offer(), 0, "the network read failed: the server sends no chats, and nothing is guessed");
  assert.equal(toHtml(chatsTpl({ chats: "yes" }, true)), "", "only the server's own two answers");
});

test("a library mission filed the missions-and-slices way (no cited lines) gets Work's mission and slice pages; one with cited lines keeps the library's", async () => {
  const { fakeEl } = await import("./browser/tpl-string.mjs");
  const savedDocument = globalThis.document; globalThis.document = { querySelector: () => ({ sheet: {}, addEventListener: (/** @type {string} */ _e, /** @type {() => void} */ f) => f?.() }) };
  const lib = { status: { read: 3, total: 3 }, projects: [{ id: "habit-tracker", title: "Habit tracker" }], name: "Claude work" };
  const row = { id: "qitem-20261216110000-aaaaaaaa", summary: "Build the CLI", state: "in-progress", slices: ["01-build-cli"] };
  const spec = { key: "01-build-cli", title: "Build CLI", intent: "A small CLI habit tracker.", items: [row], itemCount: 1 };
  try {
    // The first pass's thread (cited lines, no work) keeps the library's view; a goal being worked keeps Work's pages, cited lines or not
    // (the Operator files the person's own session into it).
    for (const [name, slice, library] of [["sop", spec, false], ["cited", { ...spec, cited, items: [], itemCount: 0 }, true], ["worked-and-cited", { ...spec, cited }, false],
      // Its work couldn't be read: it may be worked, so Work's pages, never the library's "Nothing filed here yet.".
      ["unknown-and-cited", { ...spec, cited, items: [], itemCount: 0, itemsKnown: false }, false]]) {
      const el = fakeEl({ innerHTML: "" });
      const plan = { ok: true, mission: { id: "habit-tracker", folderKey: "habit-tracker", project: "library", title: "Habit tracker", intent: "Track habits.", library: lib, workshape: "sdlc" },
        slice, slices: [slice], items: [row], ...(slice.itemsKnown === false ? { itemsKnown: false } : {}) };
      await work.main(el, { slice: "01-build-cli", mission: "habit-tracker", project: "library" }, { ...ctx, api: async (p) => p.startsWith("/api/places/work/plan?") ? plan : p === "/api/studio/apps" ? { ok: true, apps: [] } : { ok: true, items: [row] } }, new AbortController().signal);
      if (library) assert.match(el.innerHTML, /class="v2-page wk-page lib-page"/, `${name}: the library's thread page`);
      else { assert.doesNotMatch(el.innerHTML, /lib-page|Nothing filed here yet/, `${name}: never the library's empty thread`); assert.match(el.innerHTML, /A small CLI habit tracker\./, `${name}: its intent, on Work's slice page`); }
      const mel = fakeEl({ innerHTML: "" });
      await work.main(mel, { mission: "habit-tracker", project: "library" }, { ...ctx, api: async (p) => p.startsWith("/api/places/work/plan?") ? plan : { ok: true, items: [row] } }, new AbortController().signal);
      assert.equal(/class="v2-page wk-page lib-page"/.test(mel.innerHTML), library, `${name}: the mission page is ${library ? "the library's" : "Work's"}`);
    }
  } finally { if (savedDocument === undefined) delete globalThis.document; else globalThis.document = savedDocument; }
});

test("Work's sorting line: reading, stopped with the Operator's own Restart, done for the day it finished, then the next check in the person's time", () => {
  const now = Date.parse("2026-12-25T15:00:00Z"), today = new Date(now).toISOString(), lastWeek = "2026-12-18T09:00:00.000Z";
  const time = () => "7:10 AM";
  // The shell's router knows the agents place; this one knows Work only, so an agent's address is spelled here.
  const actx = { ...ctx, href: (/** @type {any} */ r) => (r.agent ? `/agents/${r.agent}?restart=${r.restart}` : ctx.href(r)) };
  const lib = (x = {}) => ({ projects: [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }], ...x });
  // Reading: the count moves, the Operator runs (or Core couldn't say).
  assert.equal(progressState({ read: 3, total: 10, reading: true }, { lib: lib({ operatorRunning: true }), now }), "reading");
  assert.equal(progressState({ read: 3, total: 10, reading: true }, { lib: lib(), now }), "reading", "unknown isn't stopped");
  // Stopped: Core reads the Operator not running; never "reading" then.
  const stopped = { read: 11, total: 12, reading: true };
  assert.equal(progressWords(stopped, { lib: lib({ operatorRunning: false }), now }), "Your Operator stopped, so sorting paused at 11 of 12.");
  const sh = toHtml(progressTpl(stopped, { lib: lib({ operatorRunning: false }), ctx: actx, now }));
  assert.ok(!/is reading your sessions/.test(sh), sh);
  assert.ok(sh.includes(`href="/agents/${OPERATOR}?restart=1"`) && sh.includes(`>${LWORDS.restart}</a>`), "Restart opens the Operator's own restart, as Needs you's does");
  // Done: finished today, for the rest of the day, with its projects counted.
  const done = { read: 10, total: 10, reading: false, updatedAt: today };
  assert.equal(progressWords(done, { lib: lib(), now }), "Your Operator has read your sessions: 4 projects so far. It checks for new ones every 10 minutes.");
  assert.equal(progressWords(done, { lib: lib({ projects: [{ id: "a" }] }), now }), "Your Operator has read your sessions: 1 project so far. It checks for new ones every 10 minutes.");
  // The interval the kit recorded, so the done line and the next check can't disagree.
  assert.equal(progressWords(done, { lib: lib({ checkEveryMs: 3_600_000 }), now }), "Your Operator has read your sessions: 4 projects so far. It checks for new ones every hour.");
  assert.equal(progressWords(done, { lib: lib({ checkEveryMs: 900_000 }), now }), "Your Operator has read your sessions: 4 projects so far. It checks for new ones every 15 minutes.");
  // Folded on a later day: only the next check, small and muted, in this browser's time.
  const old = { ...done, updatedAt: lastWeek };
  assert.equal(progressState(old, { lib: lib(), now }), "between"); assert.equal(progressWords(old, { lib: lib(), now }), "");
  const next = "2026-12-25T15:10:00.000Z";
  assert.equal(nextCheckWords(old, { lib: lib({ nextCheckAt: next }), now, time }), "Next check for new sessions: 7:10 AM.");
  assert.equal(nextCheckWords(done, { lib: lib({ nextCheckAt: next }), now, time }), "Next check for new sessions: 7:10 AM.", "under the done line too");
  assert.equal(nextCheckWords(old, { lib: lib(), now, time }), "", "no record: nothing");
  assert.equal(nextCheckWords(old, { lib: lib({ nextCheckAt: "2026-12-25T14:00:00.000Z" }), now, time }), "", "a check that's already late isn't promised");
  assert.equal(nextCheckWords({ read: 3, total: 10, reading: true }, { lib: lib({ nextCheckAt: next }), now, time }), "", "not while the first pass reads");
  const between = toHtml(progressTpl(old, { lib: lib({ nextCheckAt: next }), ctx: actx, now }));
  assert.ok(between.includes('<p class="lib-next" data-next-check>Next check for new sessions:'), between);
  assert.ok(!between.includes("lib-progress"), "no done line on a later day");
});
