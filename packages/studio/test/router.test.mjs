// The router is the navigation contract (CONTRACT-NAVIGATION §5): every link target round-trips; unknown paths are unknown, never guessed.
import test from "node:test";
import assert from "node:assert/strict";
import { makeRouter } from "../web/shell/router.mjs";
import { PLACES } from "../web/shell/registry.mjs";
const R = makeRouter(PLACES);
const rt = (t) => R.parse(R.href(t));

test("places register in the approved order, and a fifth would be one more entry", () => {
  assert.deepEqual(PLACES.map((p) => p.id), ["home", "agents", "needs", "work", "people", "files", "apps", "accounts", "settings"]);   // Accounts is Sign-ins; Settings last
  for (const p of PLACES) for (const k of ["id", "label", "glyph", "order", "parse", "href", "sidebar", "main"]) assert.ok(p[k] !== undefined, `${p.id}.${k}`);
});

test("agent links round-trip, with the tab and the item being asked about", () => {
  assert.equal(R.href({ agent: "lead@team" }), "/agents/lead%40team");
  assert.equal(R.href({ agent: "dev-qa@team", tab: "term" }), "/agents/dev-qa%40team?tab=term");
  assert.equal(R.href({ agent: "dev-qa@team", tab: "conv", about: "qitem-20261115000000-aaaaaaaa" }), "/agents/dev-qa%40team?about=qitem-20261115000000-aaaaaaaa");
  const r = rt({ agent: "dev-qa@team", tab: "work" });
  assert.equal(r.place.id, "agents"); assert.equal(r.route.agent, "dev-qa@team"); assert.equal(r.route.tab, "work");
  assert.equal(R.parse("/agents/x@y?tab=nope").route.tab, "conv", "an unknown tab is the conversation");
  assert.equal(rt({ agent: "dev-qa@team", tab: "about" }).route.tab, "about", "About is a tab of every agent");
  assert.equal(rt({ agent: "net:abc", tab: "about" }).route.tab, "about");
});


test("files round-trip, including spaces and nested folders", () => {
  const f = { root: "work", path: "missions/a b/SPEC.md" };
  assert.equal(R.href({ file: f }), "/files/work/missions/a%20b/SPEC.md");
  assert.deepEqual(rt({ file: f }).route, f);
});

test("a proposal's lead conversation keeps its folder and slice or release kind", () => {
  for (const kind of ["slice", "release"]) {
    const folder = "work:missions/photo sheets/" + (kind === "slice" ? "slices/print" : "");
    const r = rt({ agent: "lead@team", folder, kind, title: "Photo sheets & print" });
    assert.equal(r.place.id, "agents");
    assert.equal(r.route.agent, "lead@team");
    assert.equal(r.route.folder, folder);
    assert.equal(r.route.kind, kind === "release" ? "release" : "");
    assert.equal(r.route.title, "Photo sheets & print");
  }
});

test("an item link is always its Work item page (the Work place redirects a person's item to Needs you)", () => {
  assert.equal(R.href({ item: "qitem-1" }), "/work/item/qitem-1");
  const work = R.placeOf("work"), was = work.itemHome;
  work.itemHome = (id) => ({ needs: { open: id } });
  try { assert.equal(R.href({ item: "qitem-2" }), "/work/item/qitem-2", "no sync resolver is consulted"); } finally { work.itemHome = was; }
});

test("needs and work links round-trip (the shell only prefixes them)", () => {
  assert.deepEqual(rt({ needs: { stream: "NWX", open: "qitem-3" } }).route, { stream: "NWX", layer: "current", open: "qitem-3" });
  assert.deepEqual(rt({ work: { slice: "checkout-stripe" } }).route, { slice: "checkout-stripe" });
});

test("unknown or malformed paths are unknown, never another place's page", () => {
  assert.equal(R.parse("/nowhere").route.unknown, true);
  assert.equal(R.parse("/agents/a/b").route.unknown, true);
  assert.equal(R.parse("/agents/%E0%A4%A").route.unknown, true, "a malformed encoding doesn't throw");
  assert.equal(R.parse("/work/bogus/x").route.unknown, true);
  assert.equal(R.parse("/").place.id, "home", "Studio opens on Home");
  assert.equal(R.href({ app: "northwind" }), "/apps/northwind");
});

test("the viewer is for files and results only: a terminal peek is ignored", () => {
  assert.deepEqual(R.parse("/agents/x%40y?peek=file:work:a/b.md").peek, { file: { root: "work", path: "a/b.md" } });
  assert.equal(R.parse("/agents/x%40y?peek=term:x%40y").peek, null);
  assert.equal(R.withPeek({ file: { root: "work", path: "r.md" } }, "/agents/x%40y?tab=conv"), "/agents/x%40y?tab=conv&peek=file%3Awork%3Ar.md");
  assert.equal(R.withPeek(null, "/agents/x%40y?peek=file%3Aw%3Ar.md"), "/agents/x%40y");
});

test("the one drawer: a kind a place declares round-trips beside a file; an undeclared kind is no peek", () => {
  const places = [...PLACES.map((p) => (p.id === "agents" ? { ...p, peekKinds: ["knows"] } : p))];
  const R2 = makeRouter(places);
  const u = R2.withPeek({ kind: "knows", ref: "dev-qa@team\nLEARNED.md#Testing" }, "/agents/dev-qa%40team?tab=work");
  assert.match(u, /^\/agents\/dev-qa%40team\?tab=work&peek=knows%3A/);
  const p = R2.parse(u);
  assert.equal(p.route.tab, "work"); assert.deepEqual(p.peek, { kind: "knows", ref: "dev-qa@team\nLEARNED.md#Testing" });
  assert.equal(R2.peekPlace("knows").id, "agents"); assert.equal(R2.peekPlace("file").id, "files");
  assert.equal(R2.parse("/agents?peek=nope%3Ax").peek, null, "a kind no place declares is no peek");
  assert.equal(R2.withPeek({ kind: "nope", ref: "x" }, "/agents"), "/agents", "and isn't written");
  assert.deepEqual(R2.parse(R2.withPeek({ file: { root: "work", path: "a/b.md" } }, "/home")).peek, { file: { root: "work", path: "a/b.md" } }, "files are unchanged");
  assert.equal(R2.withPeek(null, u), "/agents/dev-qa%40team?tab=work", "closing drops it, the page stays");
  assert.match(R2.href({ agent: "dev-qa@team", tab: "work", peek: { kind: "knows", ref: "x" } }), /peek=knows%3Ax/);
});

test("a paired machine's file peek keeps its root whole: m:<machine>:<folder>, then the path; a local root still splits at its first ':'", () => {
  // The Files list writes ?peek=file:m:shop-b:shed:README.md for a file in a paired machine's shared folder.
  assert.deepEqual(R.parse("/files/m%3Ashop-b%3Ashed?peek=file:m:shop-b:shed:README.md").peek, { file: { root: "m:shop-b:shed", path: "README.md" } });
  assert.deepEqual(R.parse("/files/m%3Ashop-b%3AMy%20Project?peek=file:m:shop-b:My%20Project:notes/a:b.md").peek, { file: { root: "m:shop-b:My Project", path: "notes/a:b.md" } });
  // Round trip through withPeek, as the list's link does.
  const u = R.withPeek({ file: { root: "m:shop-b:shed", path: "notes/inventory.txt" } }, "/files/m%3Ashop-b%3Ashed");
  assert.deepEqual(R.parse(u).peek, { file: { root: "m:shop-b:shed", path: "notes/inventory.txt" } });
  // This machine's own roots are unchanged, a ':' in the path included.
  assert.deepEqual(R.parse("/files/work?peek=file:work:a:b.md").peek, { file: { root: "work", path: "a:b.md" } });
});

test("a place's front is what its tab opens; an agent, a card or a filter is a page inside it (a phone's tab goes back to the front)", () => {
  assert.equal(R.atFront("http://studio.local/agents", "agents"), true);
  assert.equal(R.atFront("http://studio.local/agents?peek=file:work:a.md", "agents"), true, "an open drawer is still the front");
  assert.equal(R.atFront("http://studio.local" + R.href({ agent: "lead@team" }), "agents"), false, "an agent's page is inside Agents");
  assert.equal(R.atFront("http://studio.local" + R.href({ agent: "lead@team", tab: "term" }), "agents"), false);
  assert.equal(R.atFront("http://studio.local/agents?in=loc%3Ahere", "agents"), false, "a location's list is inside Agents too");
  assert.equal(R.atFront("http://studio.local/", "home"), true, "Studio's root is Home's front");
  assert.equal(R.atFront("http://studio.local/home", "home"), true);
  assert.equal(R.atFront("http://studio.local/agents?in=loc%3Aharbor-box", "agents"), false);
  assert.equal(R.atFront("http://studio.local/agents", "needs"), false, "another place's front isn't this one's");
});

test("People links round-trip, What I bring you with them", () => {
  assert.equal(R.href({ people: {} }), "/people");
  assert.equal(R.href({ people: { who: "you", notes: true } }), "/people/you/notes");
  assert.equal(R.href({ people: { who: "maya", notes: true } }), "/people/maya/notes");
  const r = rt({ people: { who: "maya", notes: true } });
  assert.equal(r.place.id, "people"); assert.equal(r.route.who, "maya"); assert.equal(r.route.notes, true);
});
