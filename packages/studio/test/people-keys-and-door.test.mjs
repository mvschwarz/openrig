// People: a member's card key comes from the member, never their place in the read; the door's list stands when Core's read fails; the
// invite's network choice survives a redraw; a door the host has itself counts as a door; and a person whose id is "you" is never the viewer.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { toHtml } from "./browser/tpl-string.mjs";
import { withNetworkPeople, canOpenRows, canOpenList, inviteFormTpl, inviteHere, inviteThroughDoor, INVITE_WORDS, PWORDS as PEOPLE_WORDS } from "../web/places/people/index.mjs";
import { bringMain } from "../web/places/people/notes.mjs";
import { fakeEl } from "./browser/tpl-string.mjs";

const np = (people) => ({ network: null, people });

test("a member's card keeps its key when someone listed before them goes", () => {
  const before = withNetworkPeople([], np([{ name: "Rosa", state: "joined" }, { name: "Ana", state: "joined" }]));
  const after = withNetworkPeople([], np([{ name: "Ana", state: "joined" }]));
  const keyOf = (list, name) => list.find((p) => p.name === name)?.key;
  assert.equal(keyOf(after, "Ana"), keyOf(before, "Ana"), "Ana's key, and so her page's address, doesn't move");
  assert.notEqual(keyOf(before, "Rosa"), keyOf(before, "Ana"));
  // Members with no name yet are told apart among themselves, and a named member leaving doesn't move them.
  const u1 = withNetworkPeople([], np([{ name: "Rosa", state: "joined" }, { name: "", state: "invited" }, { name: "", state: "invited" }]));
  const u2 = withNetworkPeople([], np([{ name: "", state: "invited" }, { name: "", state: "invited" }]));
  assert.deepEqual(u1.filter((p) => !p.name.startsWith("Rosa")).map((p) => p.key), u2.map((p) => p.key));
  assert.equal(new Set(u2.map((p) => p.key)).size, 2);
});

test("Core's read failed but the door's list came: the list stays, each row says only what's known, and the page says Core's part is unread", () => {
  const rows = canOpenRows({ everyone: [{ email: "rosa@harbor.invalid", role: "owner", state: "admitted" }], bound: undefined, viewer: { email: "rosa@harbor.invalid" }, access: "owner" });
  assert.equal(rows.length, 1);
  const h = toHtml(canOpenList(rows, { hereUnread: true })).replace(/&#39;/g, "'");
  assert.ok(h.includes("rosa@harbor.invalid"), "the door's list is shown");
  assert.ok(h.includes(PEOPLE_WORDS.canOpenHereUnread), "and that who is a person here couldn't be read");
  assert.ok(!h.includes(PEOPLE_WORDS.canAnswer) && !h.includes(PEOPLE_WORDS.notYet) && !h.includes(PEOPLE_WORDS.youNotYet), "never a claim either way");
});

test("the invite's network box shows the person's choice, not a fresh check, when the form is drawn again", () => {
  const box = (v) => { const h = toHtml(inviteFormTpl({ network: "Harbor", machine: "lab", sending: false, line: "", bad: false, ...(v === undefined ? {} : { alsoNetwork: v }) })); return h; };
  // Drawn from the choice: a box drawn again (it was gone while the network read failed) comes back as the person left it.
  assert.match(box(undefined), /<input type="checkbox" name="network" checked(="")? data-invite-network>/, "checked until they choose otherwise");
  assert.match(box(false), /<input type="checkbox" name="network" data-invite-network>/, "unchecked stays unchecked");
  const src = fs.readFileSync(new URL("../web/places/people/index.mjs", import.meta.url), "utf8");
  assert.match(src, /if \(box\?\.matches\?\.\("\[data-invite-network\]"\)\) inv\.alsoNetwork = !!box\.checked;/, "the choice is kept as it changes");
  assert.match(src, /alsoNetwork: here\.alsoNetwork/, "and drawn from what was kept");
});

test("a door of the host's own never reads as \"anyone can open it\", and never brings the sign-in door's invite form or list", () => {
  const app = fs.readFileSync(new URL("../web/shell/app.mjs", import.meta.url), "utf8");
  assert.match(app, /get behindDoor\(\) \{ return !!S\.info\.signOut; \}/, "only the sign-in door (it serves /.openrig/signin/*) invites and lists");
  assert.match(app, /get ownDoor\(\) \{ return !!S\.info\.door; \}/);
  assert.equal(inviteHere({ ownDoor: true, behindDoor: false }), false, "no in-place form: the invite link stays");
  const h = toHtml(canOpenList([], { here: "door" })).replace(/&#39;/g, "'");
  assert.ok(h.includes(PEOPLE_WORDS.canOpenDoor));
  assert.ok(!h.includes(PEOPLE_WORDS.canOpenReach) && !h.includes(PEOPLE_WORDS.canOpenHere));
  const src = fs.readFileSync(new URL("../web/places/people/index.mjs", import.meta.url), "utf8");
  assert.match(src, /canOpenHere: !ctx\.behindDoor && [^\n]*\(ctx\.ownDoor \? "door" :/);
});

test("a 200 whose answer can't be read never says nothing was sent: the invite may have been accepted", async () => {
  const send = (f) => inviteThroughDoor({ email: "a@b.invalid", name: "", network: false }, f);
  // Accepted, then its body fails to read.
  const accepted = { status: 200, json: async () => { throw new Error("body lost"); } };
  assert.deepEqual(await send(async () => /** @type {any} */ (accepted)), { ok: false, line: INVITE_WORDS.unknown });
  // A page, not the door's JSON.
  assert.deepEqual(await send(async () => new Response("<!doctype html><title>Studio</title>", { status: 200, headers: { "content-type": "text/html" } })), { ok: false, line: INVITE_WORDS.unknown });
});

test("a person whose id is \"you\" is read as that person, never as the viewer; links to others' notes use their card's key", async () => {
  const urls = [];
  const ctx = { href: (r) => `/people/${r.people.who}/notes`, api: async (u) => { urls.push(u); return { ok: true, me: { id: "maya", name: "Maya" }, people: [{ id: "maya", name: "Maya", hasNotes: true }, { id: "you", name: "Yu", hasNotes: false }],
    person: { id: "you", name: "Yu" }, canEdit: false, notes: { text: "", revision: "r1", bytes: 0, last: null, history: [] } }; } };
  const page = () => { const el = fakeEl({}); const make = el.ownerDocument.createElement;
    el.ownerDocument.createElement = () => Object.assign(make(), { addEventListener() {}, querySelector: () => null }); return el; };
  const el = page();
  await bringMain(el, { who: "m:you", notes: true }, ctx, new AbortController().signal);
  assert.equal(urls[0], "/api/places/people/notes/you", "m:you is the person whose id is you");
  urls.length = 0;
  await bringMain(page(), { who: "you", notes: true }, ctx, new AbortController().signal);
  assert.equal(urls[0], "/api/places/people/notes", "the viewer's own");
  assert.match(el.innerHTML, /href="\/people\/m:maya\/notes"/, "another person's notes link by their card's key");
});

test("the host's info says there's a door when it has one of its own, and nothing when it has none", async (t) => {
  const http = await import("node:http");
  const { createHost } = await import("../server/host.mjs");
  const chat = { handle: async () => [200, { groups: [] }] };
  const info = async (door) => {
    const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Northwind", lead: "lead@team", customer: "maya@team", owner: { name: "Maya" }, writes: true,
      appsRoot: null, roots: {}, paneGeometry: async () => null, origins: [], dataDir: null, ...(door ? { door: "/door.invalid.mjs" } : {}) };
    // A door that admits everyone as a principal, and offers no Sign out of its own.
    const fake = async () => ({ file: "/door.invalid.mjs", describe: "test door", admission: { http: (_q, _s, next) => next({ person: "maya" }), upgrade: (_q, _s, _h, next) => next({ person: "maya" }) }, close: () => {} });
    const h = await createHost(cfg, { boxChat: chat, door: fake }); const s = http.createServer(h);
    await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => { s.close(); h.close?.(); });
    cfg.port = s.address().port;
    return (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/info`)).json();
  };
  const behind = await info(true);
  assert.equal(behind.door, true); assert.equal(behind.signOut, undefined, "no Sign out, and still a door");
  assert.equal((await info(false)).door, undefined);
});
