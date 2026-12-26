// Settings › What I bring you: a person's Needs you notes (what OpenRig learned to bring them), read for anyone here, edited and undone only
// by the person themselves, through the host's notes calls (fixed paths, the person's own session). Names are invented.
import test from "node:test";
import assert from "node:assert/strict";
import { createSettings, NOTES_WORDS } from "../server/places/settings.mjs";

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
  const handled = await createSettings()({ method }, null, { path, daemon, viewer, cfg: { writes }, readBody: async () => JSON.stringify(body), json: (code, b) => { out = { code, body: b }; } });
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
  assert.equal(other.body.person.id, "rosa"); assert.equal(other.body.canEdit, false, "anyone's notes can be read; only their own edited");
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

test("only the person edits or undoes their own notes; a visitor, another person, or a read-only Studio can't", async () => {
  for (const [viewer, why] of [[{ entityId: "maya", actorEntityId: null, admittedEmail: "rosa@example.com" }, NOTES_WORDS.onlyThem("Maya")], [{ entityId: "maya", actorEntityId: "rosa" }, NOTES_WORDS.onlyThem("Maya")]]) {
    const r = await run("POST", "/notes/save", { viewer, body: { person: "maya", text: "x", expect: "abc123" } });
    assert.equal(r.code, 403); assert.equal(r.body.why, why); assert.equal(r.calls.filter((c) => c[0] === "PUT").length, 0);
  }
  assert.equal((await run("POST", "/notes/save", { body: { person: "rosa", text: "x", expect: "" } })).code, 403, "Maya can't edit Rosa's");
  assert.equal((await run("POST", "/notes/save", { writes: false, body: { person: "maya", text: "x", expect: "abc123" } })).code, 403);
  assert.equal((await run("POST", "/notes/save", { body: { person: "maya", text: 5, expect: "abc123" } })).code, 400);
});

test("undo: the current change, by its revision, as the person; anything else says why", async () => {
  const ok = await run("POST", "/notes/undo", { body: { person: "maya", of: "abc123" } });
  assert.equal(ok.body.ok, true); assert.deepEqual(ok.calls.find((c) => c[0] === "UNDO"), ["UNDO", "maya", "abc123", "maya@external"]);
  const gone = await run("POST", "/notes/undo", { daemon: core({ undo: { status: 409, body: { ok: false, error: "stale" } } }), body: { person: "maya", of: "abc123" } });
  assert.equal(gone.code, 409); assert.equal(gone.body.why, NOTES_WORDS.undoStale);
});

// The page (web/places/settings/notes.mjs) and its route.
import settingsPlace from "../web/places/settings/index.mjs";
import { bringTpl, BRING_WORDS } from "../web/places/settings/notes.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

test("the route: /notes is mine, /notes/<id> someone's; the machines' pages are as before", () => {
  assert.deepEqual(settingsPlace.parse(["notes"]), { notes: true });
  assert.deepEqual(settingsPlace.parse(["notes", "rosa"]), { notes: "rosa" });
  assert.equal(settingsPlace.href({ notes: true }), "/notes"); assert.equal(settingsPlace.href({ notes: "rosa" }), "/notes/rosa");
  assert.deepEqual(settingsPlace.parse(["m", "station-b"]), { machine: "station-b" }); assert.deepEqual(settingsPlace.parse([]), {});
});

const st = (o = {}) => ({ editing: false, busy: false, said: null, draft: null, open: new Set(), href: (id) => `/settings/notes/${id}`, ...o });
const page = (o = {}) => ({ ok: true, me: { id: "maya", name: "Maya" }, people: [{ id: "maya", name: "Maya", hasNotes: true }, { id: "rosa", name: "Rosa", hasNotes: false }],
  person: { id: "maya", name: "Maya" }, canEdit: true, notes: { ...mayaNotes, history: mayaNotes.history }, ...o });

test("my notes: the text, the last change (who, why) with Undo, Edit, earlier versions, and other people's to read", () => {
  const h = toHtml(bringTpl(page(), st())).replace(/&#39;/g, "'");
  assert.match(h, /<h1 class="v2-title">What I bring you<\/h1>/);
  assert.match(h, /data-bring-notes>## Bring me\n- Refunds over \$500\.\n<\/div>/);
  assert.match(h, /by operator-agent \(an update from what you did\)\. <q>I'll bring refunds over \$500 at once\.<\/q> <button[^>]*data-bring-undo="abc123"/);
  assert.match(h, /data-bring-edit>Edit<\/button>/);
  assert.match(h, /data-bring-version="old111">[^<]*, you \(your own edit\)/);
  assert.match(h, /<a class="lnk" href="\/settings\/notes\/rosa" data-bring-person="rosa">Rosa<\/a> <span class="muted">\(nothing yet\)<\/span>/);
});

test("someone else's notes read only: their name in the title, no Edit or Undo; empty notes say how they fill", () => {
  const h = toHtml(bringTpl(page({ person: { id: "rosa", name: "Rosa" }, canEdit: false, notes: { text: "", revision: "", bytes: 0, last: null, history: [] } }), st())).replace(/&#39;/g, "'");
  assert.match(h, /What OpenRig brings Rosa/); assert.match(h, /Nothing yet for Rosa\./);
  assert.doesNotMatch(h, /data-bring-edit|data-bring-undo/);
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
  assert.equal((await run("GET", "/notes/rosa", { viewer: local("rosa") })).body.canEdit, false, "viewing as Rosa doesn't make the configured person Rosa");
  assert.equal((await run("POST", "/notes/save", { viewer: local("rosa"), body: { person: "rosa", text: "x", expect: "" } })).code, 403);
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
