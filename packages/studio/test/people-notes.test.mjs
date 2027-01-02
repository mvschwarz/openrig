// People › What I bring you (moved from Settings): a person's Needs you notes (what OpenRig learned to bring them), read and changed by anyone here, each change
// recorded as the one who made it (the host's notes calls: fixed paths, that person's own session). The person is told of anyone else's
// change and can undo it. Names are invented.
import test from "node:test";
import assert from "node:assert/strict";
import peopleServer, { NOTES_WORDS } from "../server/places/people.mjs";
import { createSettings } from "../server/places/settings.mjs";

const participants = { ok: true, participants: [
  { id: "maya", kind: "person", displayName: "Maya", notes: { text: "## Bring me\n- Refunds over $500.\n", revision: "abc123", bytes: 34, last: { at: "2026-12-26T01:00:00.000Z", by: "operator-agent@kernel", kind: "distill", reason: "I'll bring refunds over $500 at once." } } },
  { id: "rosa", kind: "person", displayName: "Rosa" },
  { id: "ops", kind: "shared-channel", displayName: "#ops" },
] };
const mayaNotes = { ok: true, personId: "maya", text: participants.participants[0].notes.text, revision: "abc123", bytes: 34, last: participants.participants[0].notes.last,
  history: [{ revision: "old111", at: "2026-12-20T00:00:00.000Z", by: "maya@external", kind: "person", reason: "", text: "- Refunds.\n" }] };

function core({ put = { status: 200, body: { ok: true, changed: true, revision: "def456", previous: "abc123" } }, undo = { status: 200, body: { ok: true, changed: true, revision: "old111", previous: "abc123" } } } = {}) {
  const calls = [];
  return { calls, get: async (p) => { calls.push(["GET", p]); return p === "/api/gateway/participants" ? { status: 200, body: participants }
      : p === "/api/gateway/human/maya/notes" ? { status: 200, body: mayaNotes } : p === "/api/gateway/human/rosa/notes" ? { status: 200, body: { ok: true, personId: "rosa", text: "", revision: "", bytes: 0, last: null, history: [] } } : { status: 404, body: null }; },
    notes: { put: async (id, body, session) => { calls.push(["PUT", id, body, session]); return put; }, undo: async (id, of, session) => { calls.push(["UNDO", id, of, session]); return undo; } } };
}
const run = async (method, path, { daemon = core(), viewer = { entityId: "maya", name: "Maya" }, body = null, writes = true } = {}) => {
  let out = null;
  const handled = await peopleServer({ method }, null, { path, daemon, viewer, cfg: { writes }, readBody: async () => JSON.stringify(body), json: (code, b) => { out = { code, body: b }; } });
  return { handled, ...out, calls: daemon.calls };
};

test("What I bring you: my notes, their last change and history, and everyone here whose notes can be read", async () => {
  const r = await run("GET", "/notes");
  assert.equal(r.code, 200);
  assert.deepEqual(r.body.me, { id: "maya", name: "Maya" });
  assert.deepEqual(r.body.people, [{ id: "maya", name: "Maya", hasNotes: true }, { id: "rosa", name: "Rosa", hasNotes: false }], "people only, never a shared channel");
  assert.equal(r.body.person.id, "maya"); assert.equal(r.body.canEdit, true);
  assert.equal(r.body.notes.revision, "abc123"); assert.equal(r.body.notes.history.length, 1);
  const other = await run("GET", "/notes/rosa");
  assert.equal(other.body.person.id, "rosa"); assert.equal(other.body.canEdit, true, "anyone here can read and change anyone's notes, as themselves");
  assert.equal((await run("GET", "/notes/nobody")).code, 404);
  assert.equal((await run("GET", "/notes", { viewer: { owner: true } })).body.me, null, "nobody chosen: the list, and no notes of one's own");
});

test("saving: the person's own edit, as them, from the revision they read; a stale one says so and keeps their words", async () => {
  const ok = await run("POST", "/notes/save", { body: { person: "maya", text: "- Refunds over $1000.\n", expect: "abc123" } });
  assert.equal(ok.code, 200); assert.equal(ok.body.ok, true); assert.equal(ok.body.revision, "def456");
  assert.deepEqual(ok.calls.find((c) => c[0] === "PUT"), ["PUT", "maya", { text: "- Refunds over $1000.\n", expect: "abc123" }, "maya@external"]);
  const stale = await run("POST", "/notes/save", { daemon: core({ put: { status: 409, body: { ok: false, error: "stale" } } }), body: { person: "maya", text: "x", expect: "abc123" } });
  assert.equal(stale.code, 409); assert.equal(stale.body.why, NOTES_WORDS.stale);
  const tooLong = await run("POST", "/notes/save", { daemon: core({ put: { status: 413, body: { ok: false, error: "too_long" } } }), body: { person: "maya", text: "x", expect: "abc123" } });
  assert.equal(tooLong.body.why, NOTES_WORDS.tooLong);
});

test("anyone here acting as a person changes anyone's notes, recorded as themselves; a visitor, or a read-only Studio, can't", async () => {
  // Rosa changes Maya's notes: sent as Rosa (Core records it as her edit and tells Maya, with Undo), never as Maya.
  const rosa = await run("POST", "/notes/save", { viewer: { entityId: "maya", actorEntityId: "rosa" }, body: { person: "maya", text: "- Refunds go to Rosa.\n", expect: "abc123" } });
  assert.equal(rosa.code, 200); assert.deepEqual(rosa.calls.find((c) => c[0] === "PUT"), ["PUT", "maya", { text: "- Refunds go to Rosa.\n", expect: "abc123" }, "rosa@external"]);
  const undo = await run("POST", "/notes/undo", { viewer: { entityId: "maya", actorEntityId: "rosa" }, body: { person: "maya", of: "abc123" } });
  assert.deepEqual(undo.calls.find((c) => c[0] === "UNDO"), ["UNDO", "maya", "abc123", "rosa@external"]);
  // Someone this Studio can't name (a visitor) records nothing.
  const visitor = await run("POST", "/notes/save", { viewer: { entityId: "maya", actorEntityId: null, admittedEmail: "rosa@example.com" }, body: { person: "maya", text: "x", expect: "abc123" } });
  assert.equal(visitor.code, 403); assert.equal(visitor.body.why, NOTES_WORDS.noActor); assert.equal(visitor.calls.filter((c) => c[0] === "PUT").length, 0);
  assert.equal((await run("GET", "/notes/rosa", { viewer: { entityId: "maya", actorEntityId: null } })).body.canEdit, false);
  assert.equal((await run("POST", "/notes/save", { writes: false, body: { person: "maya", text: "x", expect: "abc123" } })).code, 403);
  assert.equal((await run("POST", "/notes/save", { body: { person: "maya", text: 5, expect: "abc123" } })).code, 400);
});

test("undo: the current change, by its revision, as the person; anything else says why", async () => {
  const ok = await run("POST", "/notes/undo", { body: { person: "maya", of: "abc123" } });
  assert.equal(ok.body.ok, true); assert.deepEqual(ok.calls.find((c) => c[0] === "UNDO"), ["UNDO", "maya", "abc123", "maya@external"]);
  const gone = await run("POST", "/notes/undo", { daemon: core({ undo: { status: 409, body: { ok: false, error: "stale" } } }), body: { person: "maya", of: "abc123" } });
  assert.equal(gone.code, 409); assert.equal(gone.body.why, NOTES_WORDS.undoStale);
});

// The page (web/places/people/notes.mjs) and its route: /people/<id>/notes, /people/you/notes for one's own.
import peoplePlace from "../web/places/people/index.mjs";
import settingsPlace from "../web/places/settings/index.mjs";
import { bringTpl, BRING_WORDS, doneWords } from "../web/places/people/notes.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

test("the route: /notes is mine, /notes/<id> someone's; the machines' pages are as before", () => {
  assert.deepEqual(peoplePlace.parse(["you", "notes"]), { who: "you", notes: true });
  assert.deepEqual(peoplePlace.parse(["rosa", "notes"]), { who: "rosa", notes: true });
  assert.equal(peoplePlace.href({ who: "you", notes: true }), "/you/notes"); assert.equal(peoplePlace.href({ who: "rosa", notes: true }), "/rosa/notes");
  assert.deepEqual(peoplePlace.parse(["rosa"]), { who: "rosa" }); assert.deepEqual(peoplePlace.parse([]), {});
  // Settings keeps only its own: no notes route, and its server answers none (moved to People).
  assert.equal(settingsPlace.parse(["notes"]), null);
  assert.deepEqual(settingsPlace.parse(["m", "station-b"]), { machine: "station-b" });
});

const st = (o = {}) => ({ editing: false, busy: false, said: null, draft: null, open: new Set(), href: (id) => `/people/${id}/notes`, ...o });
const page = (o = {}) => ({ ok: true, me: { id: "maya", name: "Maya" }, people: [{ id: "maya", name: "Maya", hasNotes: true }, { id: "rosa", name: "Rosa", hasNotes: false }],
  person: { id: "maya", name: "Maya" }, canEdit: true, notes: { ...mayaNotes, history: mayaNotes.history }, ...o });

test("my notes: the text, the last change (who, why) with Undo, Edit, earlier versions, and other people's to read", () => {
  const h = toHtml(bringTpl(page(), st())).replace(/&#39;/g, "'");
  assert.match(h, /<h1 class="v2-title">What I bring you<\/h1>/);
  assert.match(h, /data-bring-notes>## Bring me\n- Refunds over \$500\.\n<\/div>/);
  assert.match(h, /by operator-agent \(an update from what you did\)\. <q>I'll bring refunds over \$500 at once\.<\/q> <button[^>]*data-bring-undo="abc123"/);
  assert.match(h, /data-bring-edit>Edit<\/button>/);
  assert.match(h, /data-bring-version="old111">[^<]*, you \(your own edit\)/);
  assert.match(h, /<a class="lnk" href="\/people\/rosa\/notes" data-bring-person="rosa">Rosa<\/a> <span class="muted">\(nothing yet\)<\/span>/);
});

test("someone else's notes: their name in the title, who can change them, and Edit when I can; empty notes say how they fill", () => {
  const h = toHtml(bringTpl(page({ person: { id: "rosa", name: "Rosa" }, canEdit: false, notes: { text: "", revision: "", bytes: 0, last: null, history: [] } }), st())).replace(/&#39;/g, "'");
  assert.match(h, /What OpenRig brings Rosa/); assert.match(h, /Nothing yet for Rosa\./);
  assert.doesNotMatch(h, /data-bring-edit|data-bring-undo/);
  assert.doesNotMatch(h, /Only Rosa can/);
  assert.match(h, new RegExp(BRING_WORDS.readOnlyOf("Rosa").slice(0, 40).replace(/[.*+?^${}()|[\]\\"]/g, "\\$&")));
  const can = toHtml(bringTpl(page({ person: { id: "rosa", name: "Rosa" }, canEdit: true, notes: { text: "- Bring Rosa refunds.\n", revision: "aaa111", bytes: 22,
    last: { revision: "aaa111", at: "2026-12-26T01:00:00.000Z", by: "rosa@external", kind: "person", reason: "" }, history: [] } }), st())).replace(/&#39;/g, "'");
  assert.match(can, /data-bring-edit/); assert.match(can, /Anyone here can change it/);
  assert.match(can, /by Rosa \(their own edit\)/, "Rosa's own edit, seen by Maya, is hers, not Maya's");
  assert.match(toHtml(bringTpl(page({ notes: { text: "", revision: "", bytes: 0, last: null, history: [] } }), st())).replace(/&#39;/g, "'"), new RegExp(BRING_WORDS.empty.slice(0, 40).replace(/[.*+?^${}()|[\]\\"]/g, ".")));
  assert.match(toHtml(bringTpl(page({ person: null, me: null, canEdit: false, notes: null }), st())).replace(/&#39;/g, "'"), /Choose who you are/);
});

test("editing keeps the person's words after a refused save, with why", () => {
  const h = toHtml(bringTpl(page(), st({ editing: true, draft: "- My own words\n", said: { text: NOTES_WORDS.stale, bad: true } }))).replace(/&#39;/g, "'");
  assert.match(h, /role="alert" data-bring-said>Your notes changed since you opened them/);
  assert.match(h, /data-bring-save/); assert.doesNotMatch(h, /data-bring-undo/, "no Undo while editing");
});

test("on this computer's own page the host acts as its configured person (actorSession): they edit and undo their own notes, nobody else's", async () => {
  // The host's real local viewer: no signed-in actor, the configured customer seat as the actor, the pick as the view.
  const local = (view, session = "maya@external") => ({ entityId: view, viewEntityId: view, actorEntityId: null, actorSession: session, actorLocal: true, name: view });
  const mine = await run("GET", "/notes", { viewer: local("maya") });
  assert.equal(mine.body.canEdit, true, "Maya at her own computer edits her own notes");
  const saved = await run("POST", "/notes/save", { viewer: local("maya"), body: { person: "maya", text: "- Refunds over $1000.\n", expect: "abc123" } });
  assert.equal(saved.code, 200); assert.deepEqual(saved.calls.find((c) => c[0] === "PUT")?.[3], "maya@external");
  assert.equal((await run("POST", "/notes/undo", { viewer: local("maya"), body: { person: "maya", of: "abc123" } })).code, 200);
  // Viewing as Rosa, the change is still Maya's (the person this Studio acts as): recorded as hers, and Rosa is told.
  assert.equal((await run("GET", "/notes/rosa", { viewer: local("rosa") })).body.canEdit, true);
  const asMaya = await run("POST", "/notes/save", { viewer: local("rosa"), body: { person: "rosa", text: "x", expect: "" } });
  assert.equal(asMaya.code, 200); assert.equal(asMaya.calls.find((c) => c[0] === "PUT")?.[3], "maya@external");
  assert.equal((await run("GET", "/notes", { viewer: local("maya", "human@host") })).body.canEdit, false, "Core's unattributed person is nobody's notes");
});

test("a save longer than notes can be says so, not that it isn't a person's notes", async () => {
  const r = await run("POST", "/notes/save", { body: { person: "maya", text: "x".repeat(6145), expect: "abc123" } });
  assert.equal(r.code, 413); assert.equal(r.body.why, NOTES_WORDS.tooLong);
  assert.equal(r.calls.filter((c) => c[0] === "PUT").length, 0);
});

test("a change from outside any seat (a CLI with no sender) reads as someone outside a seat, never a raw placeholder", () => {
  const h = toHtml(bringTpl(page({ notes: { ...mayaNotes, last: { ...mayaNotes.last, by: "<unknown sender>", kind: "distill" } } }), st())).replace(/&#39;/g, "'");
  assert.match(h, /by someone outside a seat \(an update from what you did\)/);
  assert.doesNotMatch(h, /unknown sender/);
});

test("my own notes I can't change here (viewing as someone this Studio doesn't act as): no promise to change anything, and why, with no Edit or Undo", () => {
  const h = toHtml(bringTpl(page({ canEdit: false }), st())).replace(/&#39;/g, "'");
  assert.doesNotMatch(h, /Change anything/);
  assert.match(h, new RegExp(BRING_WORDS.readOnly.slice(0, 40).replace(/[.*+?^${}()|[\]\\"]/g, "\\$&")));
  assert.doesNotMatch(h, /data-bring-edit|data-bring-undo/);
  assert.match(toHtml(bringTpl(page(), st())), /Change anything/, "when I can, the lede still says so");
});

test("an edit by someone else reads as an edit, with who made it", () => {
  const h = toHtml(bringTpl(page({ notes: { ...mayaNotes, last: { ...mayaNotes.last, by: "rosa@external", kind: "edit", reason: "Refunds go to me now" } } }), st())).replace(/&#39;/g, "'");
  assert.match(h, /by Rosa \(an edit\)\. <q>Refunds go to me now<\/q>/, "a person is named by their name, never their id");
});

test("a malformed address for someone's notes is nobody's notes, never a crash", async () => {
  const r = await run("GET", "/notes/%E0");
  assert.equal(r.code, 404); assert.equal(r.body.why, NOTES_WORDS.noPerson);
});

// The host's notes calls: fixed paths and bodies, sent as a person's own session, the one acting (anyone's notes), never an agent's.
import http from "node:http";
import { createHost } from "../server/host.mjs";
test("the host sends a notes change as the person acting, for anyone's notes; never as an agent or to another path", async (t) => {
  const sent = [], got = [];
  const cfg = { port: 0, origins: [], daemon: "http://daemon.invalid", bearer: "", owner: { name: "Maya" }, person: "maya", people: {}, roots: {}, appsRoot: null, dataDir: null };
  const handler = await createHost(cfg, {
    fetchImpl: async (u, init) => {
      const url = new URL(String(u));
      if (url.pathname.startsWith("/api/gateway/human/")) { sent.push([init.method, url.pathname, init.headers["x-openrig-session"]]); return new Response(JSON.stringify({ ok: true })); }
      return new Response(JSON.stringify({ humans: [{ entityId: "maya", displayName: "Maya" }] }));
    },
    accessGate: null,
    places: { people: async (_req, _res, args) => {
      got.push((await args.daemon.notes.put("maya", { text: "x", expect: "" }, "rosa@external")).status);
      got.push((await args.daemon.notes.undo("maya", "abc", "maya@external")).status);
      got.push((await args.daemon.notes.put("maya", { text: "x", expect: "" }, "dev-build@greystone")).status);
      got.push((await args.daemon.notes.put("../x", { text: "x", expect: "" }, "rosa@external")).status);
      return args.json(200, { ok: true });
    } },
  });
  const server = http.createServer(handler); await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close()); cfg.port = server.address().port;
  await fetch(`http://127.0.0.1:${cfg.port}/api/places/people/`);
  assert.deepEqual(got, [200, 200, 403, 403]);
  assert.deepEqual(sent, [["PUT", "/api/gateway/human/maya/notes", "rosa@external"], ["POST", "/api/gateway/human/maya/notes/undo", "maya@external"]]);
});

// A teammate's change whose update to the person couldn't be filed: saved, and said, never a plain "Saved." beside "is told each time".
test("a change the person couldn't be told of says so, and tells the one who made it to tell them", async () => {
  const r = await run("POST", "/notes/save", { viewer: { entityId: "maya", actorEntityId: "rosa" },
    daemon: core({ put: { status: 200, body: { ok: true, changed: true, revision: "def456", previous: "abc123", told: false } } }), body: { person: "maya", text: "x", expect: "abc123" } });
  assert.equal(r.code, 200); assert.equal(r.body.told, false);
  assert.equal((await run("POST", "/notes/save", { body: { person: "maya", text: "x", expect: "abc123" } })).body.told, null, "nobody to tell: null");
  assert.equal(doneWords({ ok: true, told: false }, "Maya", BRING_WORDS.saved), BRING_WORDS.notTold("Maya"));
  assert.equal(BRING_WORDS.notTold("Maya"), "Saved, but Maya couldn't be told just now. Tell them yourself.");
  assert.equal(doneWords({ ok: true, told: "qitem-1" }, "Maya", BRING_WORDS.saved), BRING_WORDS.saved);
  assert.equal(doneWords({ ok: true, told: null }, "Maya", BRING_WORDS.undone), BRING_WORDS.undone);
});

test("Edit and Undo only where a change can be made: a Studio with writes off offers neither", async () => {
  assert.equal((await run("GET", "/notes")).body.canEdit, true);
  assert.equal((await run("GET", "/notes", { writes: false })).body.canEdit, false);
});

test("a change sent with no answer back says it may have gone through, never that it wasn't saved; a refusal still says so", async () => {
  const lost = await run("POST", "/notes/save", { daemon: core({ put: { status: 0, body: null } }), body: { person: "maya", text: "- New\n", expect: "abc123" } });
  assert.equal(lost.code, 502); assert.equal(lost.body.unconfirmed, true); assert.equal(lost.body.why, NOTES_WORDS.unconfirmedSave);
  const lostUndo = await run("POST", "/notes/undo", { daemon: core({ undo: { status: 0, body: null } }), body: { person: "maya", of: "abc123" } });
  assert.equal(lostUndo.body.why, NOTES_WORDS.unconfirmedUndo);
  const refused = await run("POST", "/notes/save", { daemon: core({ put: { status: 503, body: { ok: false, error: "write_failed" } } }), body: { person: "maya", text: "- New\n", expect: "abc123" } });
  assert.equal(refused.body.why, NOTES_WORDS.failed); assert.equal(refused.body.unconfirmed, undefined);
});

test("a save refused because the notes changed shows the newer notes, and the next save waits for the person's choice", async () => {
  const { fakeEl } = await import("./browser/tpl-string.mjs");
  const { bringMain } = await import("../web/places/people/notes.mjs");
  const newer = { ...page().notes, text: "- Someone else's newer line\n", revision: "zzz999" };
  let reads = 0; const posts = [];
  const ctx = { href: () => "/people/you/notes", api: async (/** @type {string} */ _u, /** @type {any} */ o) => {
    if (o?.method === "POST") { posts.push(o.body); return posts.length === 1 ? { ok: false, stale: true, why: NOTES_WORDS.stale } : { ok: true, changed: true, revision: "new000", told: null }; }
    reads++; return reads === 1 ? page() : page({ notes: newer });
  } };
  let typed = "- My own words\n", onClick = /** @type {any} */ (null);
  const el = fakeEl({}); const make = el.ownerDocument.createElement;
  el.ownerDocument.createElement = () => { const r = make(); r.addEventListener = (/** @type {string} */ t, /** @type {any} */ fn) => { if (t === "click") onClick = fn; };
    r.querySelector = (/** @type {string} */ s) => s === "[data-bring-text]" ? { value: typed, focus() {} } : null; return r; };
  await bringMain(el, { notes: true }, ctx, new AbortController().signal);
  const press = async (/** @type {string} */ key) => { onClick({ target: { closest: () => ({ dataset: { [key]: "" } }) } }); await new Promise((ok) => setTimeout(ok, 20)); };
  await press("bringEdit");
  await press("bringSave");
  assert.equal(posts[0].expect, "abc123", "saved from the version the edit started from");
  const h = el.innerHTML.replace(/&#39;/g, "'");
  assert.match(h, /data-bring-newer>[\s\S]*Someone else's newer line/, "the newer notes are shown");
  assert.match(h, /<button class="btn pri sm" type="button" data-bring-save disabled/, "no save until the person chooses");
  assert.match(h, /data-bring-said>Your notes changed since you opened them/);
  await press("bringKeepMine");
  assert.doesNotMatch(el.innerHTML, /data-bring-newer/);
  await press("bringSave");
  assert.deepEqual(posts[1], { person: "maya", text: "- My own words\n", expect: "zzz999" }, "saved over the newer version on purpose, from it");
});

test("a save that went through whose read-back fails says both: saved, and that the notes couldn't be read again", async () => {
  const { fakeEl } = await import("./browser/tpl-string.mjs");
  const { bringMain } = await import("../web/places/people/notes.mjs");
  let reads = 0;
  const ctx = { href: () => "/people/you/notes", api: async (/** @type {string} */ _u, /** @type {any} */ o) => {
    if (o?.method === "POST") return { ok: true, changed: true, revision: "new000", told: null };
    reads++; return reads === 1 ? page() : { ok: false, why: "Studio couldn't read the notes." };
  } };
  let onClick = /** @type {any} */ (null);
  const el = fakeEl({}); const make = el.ownerDocument.createElement;
  el.ownerDocument.createElement = () => { const r = make(); r.addEventListener = (/** @type {string} */ t, /** @type {any} */ fn) => { if (t === "click") onClick = fn; };
    r.querySelector = (/** @type {string} */ s) => s === "[data-bring-text]" ? { value: "- My own words\n", focus() {} } : null; return r; };
  await bringMain(el, { notes: true }, ctx, new AbortController().signal);
  const press = async (/** @type {string} */ key) => { onClick({ target: { closest: () => ({ dataset: { [key]: "" } }) } }); await new Promise((ok) => setTimeout(ok, 20)); };
  await press("bringEdit");
  await press("bringSave");
  const h = el.innerHTML.replace(/&#39;/g, "'");
  assert.match(h, /data-bring-said>[^<]*Saved/, "the save is still said");
  assert.ok(h.includes(BRING_WORDS.readBackFailed), "and that the notes couldn't be read back");
  assert.doesNotMatch(h, /role="alert">Studio couldn't read the notes/, "the read error doesn't replace the page");
});

test("writes off: the reason under the notes says changing notes is turned off, never that Studio doesn't know who you are", async () => {
  const r = await run("GET", "/notes", { writes: false });
  assert.equal(r.body.writesOff, true); assert.equal(r.body.canEdit, false);
  assert.equal((await run("GET", "/notes")).body.writesOff, undefined);
  const h = toHtml(bringTpl(r.body, st())).replace(/&#39;/g, "'");
  assert.ok(h.includes(BRING_WORDS.readOnlyWrites)); assert.ok(!h.includes("doesn't know who you are"));
  const other = toHtml(bringTpl((await run("GET", "/notes/rosa", { writes: false })).body, st())).replace(/&#39;/g, "'");
  assert.ok(other.includes(BRING_WORDS.readOnlyWritesOf("Rosa")));
});

test("a save Core never answered that did land says Saved. and leaves Edit; one that didn't keeps the words and says it couldn't tell", async () => {
  const { fakeEl } = await import("./browser/tpl-string.mjs");
  const { bringMain } = await import("../web/places/people/notes.mjs");
  for (const landed of [true, false]) {
    let reads = 0;
    const ctx = { href: () => "/people/you/notes", api: async (/** @type {string} */ _u, /** @type {any} */ o) => {
      if (o?.method === "POST") return { ok: false, unconfirmed: true, why: NOTES_WORDS.unconfirmedSave };
      reads++; return reads === 1 || !landed ? page() : page({ notes: { ...page().notes, text: "- My own words\n", revision: "lan000" } });
    } };
    let onClick = /** @type {any} */ (null);
    const el = fakeEl({}); const make = el.ownerDocument.createElement;
    el.ownerDocument.createElement = () => { const r = make(); r.addEventListener = (/** @type {string} */ t, /** @type {any} */ fn) => { if (t === "click") onClick = fn; };
      r.querySelector = (/** @type {string} */ s) => s === "[data-bring-text]" ? { value: "- My own words\n", focus() {} } : null; return r; };
    await bringMain(el, { notes: true }, ctx, new AbortController().signal);
    const press = async (/** @type {string} */ key) => { onClick({ target: { closest: () => ({ dataset: { [key]: "" } }) } }); await new Promise((ok) => setTimeout(ok, 20)); };
    await press("bringEdit"); await press("bringSave");
    const h = el.innerHTML.replace(/&#39;/g, "'");
    if (landed) {
      assert.match(h, /data-bring-said>Saved\.</); assert.doesNotMatch(h, /data-bring-newer|data-bring-text/, "out of Edit, no newer-notes card");
    } else {
      assert.match(h, /data-bring-said>Studio couldn't tell whether that was saved/); assert.match(h, /data-bring-text/, "still editing, words kept");
    }
  }
});

// The people list, an edit while Save is out, the busy guard, an uncertain save, and a draft across
// Studio's update Reload.
test("the notes page lists no routing-only person (the config's hiddenPeople), yet their notes still open by address", async () => {
  const viewer = { entityId: "maya", name: "Maya", hiddenPeople: ["rosa"] };
  const r = await run("GET", "/notes", { viewer });
  assert.deepEqual(r.body.people.map((/** @type {any} */ p) => p.id), ["maya"]);
  const direct = await run("GET", "/notes/rosa", { viewer });
  assert.equal(direct.code, 200); assert.equal(direct.body.person.id, "rosa");
});

/** The value a drawn template binds to the notes box (`.value=${…}`), or undefined when it draws no box. @param {any} v @returns {any} */
function boxBinding(v) {
  if (Array.isArray(v)) { for (const x of v) { const b = boxBinding(x); if (b !== undefined) return b; } return undefined; }
  if (!v || typeof v !== "object" || !Array.isArray(v.strings) || !Array.isArray(v.values)) return undefined;
  for (let i = 0; i < v.values.length; i++) {
    // In the box's own tag (other bindings may split it): the text since its opening, with no ">" yet, ends in ".value=".
    if (/<textarea data-bring-text[^>]*\.value=$/.test(v.strings.slice(0, i + 1).join("\u0000"))) return v.values[i];
    const b = boxBinding(v.values[i]); if (b !== undefined) return b;
  }
  return undefined;
}

/** The page run in the fake DOM: its click and input handlers, the box (its value set from the page's own .value binding when that
 *  changes, as lit sets it; `typed` is what the person typed before), and a fake sessionStorage. */
async function livePage(/** @type {any} */ api, { typed = "- My own words\n", storage = new Map() } = {}) {
  const { fakeEl } = await import("./browser/tpl-string.mjs");
  const { bringMain } = await import("../web/places/people/notes.mjs");
  const box = { value: typed, focus() {} };
  /** @type {Record<string, any>} */ const on = {};
  const el = fakeEl({}); const make = el.ownerDocument.createElement;
  let bound = /** @type {any} */ (undefined);
  el.ownerDocument.createElement = () => { const r = make(); r.addEventListener = (/** @type {string} */ t, /** @type {any} */ fn) => { on[t] = fn; };
    r.querySelector = (/** @type {string} */ s) => s === "[data-bring-text]" ? box : null;
    const drawIt = r._$litPart$._$AI; r._$litPart$._$AI = (/** @type {any} */ v) => { drawIt(v); const b = boxBinding(v); if (b !== undefined && b !== bound) box.value = b; bound = b; };
    return r; };
  const prev = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: { getItem: (/** @type {string} */ k) => storage.get(k) ?? null,
    setItem: (/** @type {string} */ k, /** @type {string} */ v) => { storage.set(k, v); }, removeItem: (/** @type {string} */ k) => { storage.delete(k); } } });
  const done = () => { if (prev) Object.defineProperty(globalThis, "sessionStorage", prev); else delete (/** @type {any} */ (globalThis)).sessionStorage; };
  await bringMain(el, { notes: true }, { href: () => "/people/you/notes", api }, new AbortController().signal);
  const press = async (/** @type {string} */ key) => { on.click({ target: { closest: () => ({ dataset: { [key]: "" } }) } }); await new Promise((ok) => setTimeout(ok, 20)); };
  const type = (/** @type {string} */ v) => { box.value = v; on.input?.({ target: Object.assign(box, { matches: (/** @type {string} */ s) => s === "[data-bring-text]" }) }); };
  return { el, box, press, type, storage, done, html: () => el.innerHTML.replace(/&#39;/g, "'") };
}

test("while Save is out the box is read-only and Save stays busy until the notes are read back", async () => {
  /** @type {(v: any) => void} */ let answer = () => {}; /** @type {(v: any) => void} */ let reread = () => {}; let reads = 0;
  const p = await livePage(async (/** @type {string} */ _u, /** @type {any} */ o) => o?.method === "POST" ? new Promise((ok) => { answer = ok; })
    : ++reads === 1 ? page() : new Promise((ok) => { reread = ok; }));
  try {
    await p.press("bringEdit"); await p.press("bringSave");
    assert.match(p.html(), /<textarea data-bring-text[^>]* readonly/, "the box can't change under the save");
    answer({ ok: true, changed: true, revision: "def456", told: null }); await new Promise((ok) => setTimeout(ok, 20));
    assert.match(p.html(), /data-bring-undo="abc123" disabled|data-bring-save disabled/, "still busy while the notes are read back");
    reread(page({ notes: { ...page().notes, text: "- My own words\n", revision: "def456" } })); await new Promise((ok) => setTimeout(ok, 20));
    assert.doesNotMatch(p.html(), / disabled/, "free once the read is back");
  } finally { p.done(); }
});

test("an unanswered save counts as saved only when the notes now hold exactly those words, and on someone else's says their being told is unknown", async () => {
  for (const [stored, mine, expect] of /** @type {const} */ ([["- My own words", true, "keeps"], ["- My own words\n", true, "saved"], ["- My own words\n", false, "unknown"]])) {
    let reads = 0;
    const p = await livePage(async (/** @type {string} */ _u, /** @type {any} */ o) => o?.method === "POST" ? { ok: false, unconfirmed: true, why: NOTES_WORDS.unconfirmedSave }
      : page({ ...(mine ? {} : { me: { id: "rosa", name: "Rosa" } }), notes: { ...page().notes, ...(++reads > 1 ? { text: stored, revision: "lan000" } : {}) } }));
    try {
      await p.press("bringEdit"); p.type("- My own words\n"); await p.press("bringSave");
      const h = p.html();
      if (expect === "keeps") { assert.match(h, /data-bring-said>Studio couldn't tell whether that was saved/); assert.match(h, /data-bring-text/); }
      else if (expect === "saved") assert.match(h, /data-bring-said>Saved\.</);
      else { assert.ok(h.includes(`data-bring-said>${BRING_WORDS.toldUnknown("Maya")}<`), h.slice(0, 400)); assert.doesNotMatch(h, /data-bring-text/); }
    } finally { p.done(); }
  }
  assert.equal(BRING_WORDS.toldUnknown("Maya"), "Saved, but Studio couldn't confirm Maya was told. Tell them yourself if they should know.");
});

test("what's typed in the notes, and the version it started from, come back after Studio's update Reload; a save or Cancel drops them", async () => {
  const storage = new Map();
  const first = await livePage(async () => page(), { storage });
  try { await first.press("bringEdit"); first.type("- Typed before the reload\n"); } finally { first.done(); }
  assert.equal(storage.size, 1, "kept in this tab");
  let reads = 0; const posts = /** @type {any[]} */ ([]);
  // Nothing typed this time: the box holds only what the page binds to it.
  const again = await livePage(async (/** @type {string} */ _u, /** @type {any} */ o) => o?.method === "POST" ? (posts.push(o.body), { ok: true, changed: true, revision: "def456", told: null })
    : ++reads === 1 ? page({ notes: { ...page().notes, text: "- Someone's newer line\n", revision: "zzz999" } }) : page(), { storage, typed: "" });
  try {
    const h = again.html();
    assert.match(h, /<textarea data-bring-text/, "back in Edit");
    assert.equal(again.box.value, "- Typed before the reload\n", "the box shows the draft, never the saved notes");
    assert.match(h, /data-bring-newer/, "from the version it started on: the newer notes are shown first");
    await again.press("bringKeepMine"); await again.press("bringSave");
    assert.deepEqual(posts[0], { person: "maya", text: "- Typed before the reload\n", expect: "zzz999" }, "the draft, saved over the newer notes on purpose");
    assert.equal(storage.size, 0, "saved: nothing kept");
  } finally { again.done(); }
  const third = await livePage(async () => page(), { storage });
  try { await third.press("bringEdit"); third.type("- Second thoughts\n"); await third.press("bringCancel"); assert.equal(storage.size, 0, "Cancel drops it"); } finally { third.done(); }
});

test("a save reads back the person it changed, by address, even if another tab now views as someone else", async () => {
  const urls = /** @type {string[]} */ ([]);
  const p = await livePage(async (/** @type {string} */ u, /** @type {any} */ o) => { if (o?.method === "POST") return { ok: true, changed: true, revision: "def456", told: null };
    urls.push(u); return urls.length === 1 ? page() : page({ person: { id: "rosa", name: "Rosa" } }); });
  try {
    await p.press("bringEdit"); await p.press("bringSave");
    assert.deepEqual(urls, ["/api/places/people/notes", "/api/places/people/notes/maya"]);
  } finally { p.done(); }
});

// One place for the notes: Settings' server answers no notes route any more; People's does.
test("Settings answers no notes route; People's server does", async () => {
  let out = null;
  const handled = await createSettings()({ method: "GET" }, null, { path: "/notes", daemon: core(), viewer: { entityId: "maya" }, cfg: { writes: true }, readBody: async () => "", json: (code, b) => { out = { code, b }; } });
  assert.notEqual(out?.b?.person?.id, "maya", "no notes from Settings");
  assert.equal((await run("GET", "/notes")).code, 200);
  assert.equal(handled === true && out?.b?.notes !== undefined, false);
});
