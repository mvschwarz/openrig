// "Add me": a local Studio with no one set up names its person from People. The host adds Core's person
// through its one addHuman (a test passes its own), then makes them this browser's Viewing as pick. With someone already
// set up, or with a bad name, it refuses and adds no one. The name field is prefilled with the computer user's full name when it's readable.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost, attachHost } from "../server/host.mjs";
import { SELF_WORDS, nameOf, idOfName, fullNameFrom, ownFullName } from "../server/add-self.mjs";
import people, { peopleTpl, ADD_ME_WORDS, PWORDS } from "../web/places/people/index.mjs";
import { peopleOutcome } from "../web/shell/people.mjs";
import { fakeEl, toHtml } from "./browser/tpl-string.mjs";
import { api } from "../web/shell/api.mjs";

/** A host on 127.0.0.1: Core's people (`humans`, entityId/displayName) and the addHuman stand-in. */
async function host(t, { humans = [], addHuman = null, fullName = async () => "Rosa Díaz" } = {}) {
  const adds = [];
  const fetchImpl = async (/** @type {any} */ u) => String(u).endsWith("/api/gateway/connections") ? new Response(JSON.stringify({ humans }), { headers: { "content-type": "application/json" } })
    : new Response("{}", { status: 404 });
  const add = addHuman ?? (async (/** @type {string} */ id, /** @type {string} */ name) => { adds.push({ id, name }); humans.push({ entityId: id, displayName: name }); });
  const cfg = { port: 0, frontDoor: "desk", daemon: "http://daemon.invalid", owner: { name: "Rosa" }, roots: {}, apps: [], origins: [] };
  const h = await createHost(cfg, { fetchImpl, addHuman: add, fullName });
  const s = attachHost(http.createServer(), h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
  cfg.port = /** @type {any} */ (s.address()).port;   // the host answers only at its own address
  const origin = `http://127.0.0.1:${/** @type {any} */ (s.address()).port}`;
  const headers = {};
  const self = async (/** @type {any} */ body) => { const r = await fetch(origin + "/api/studio/people/self", { method: "POST", headers: { ...headers, origin, "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json(), cookie: r.headers.get("set-cookie") ?? "" }; };
  const read = async (cookie = "") => (await fetch(origin + "/api/studio/people", { headers: { ...headers, ...(cookie ? { cookie } : {}) } })).json();
  const pick = async (/** @type {any} */ person) => { const r = await fetch(origin + "/api/studio/person", { method: "POST", headers: { ...headers, origin, "content-type": "application/json" }, body: JSON.stringify({ person }) });
    return { status: r.status, body: await r.json(), cookie: r.headers.get("set-cookie") ?? "" }; };
  return { adds, self, read, pick };
}

test("a local Studio with no one set up: People offers Add me with the computer user's name; the route adds the person and sets the view", async (t) => {
  const h = await host(t);
  const before = await h.read();
  assert.deepEqual(before.people, []); assert.deepEqual(before.addSelf, { suggest: "Rosa Díaz" });
  const r = await h.self({ name: "  Rosa  Díaz " });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body, { ok: true, person: "rosa-diaz", name: "Rosa Díaz" });
  assert.deepEqual(h.adds, [{ id: "rosa-diaz", name: "Rosa Díaz" }], "Core's person, through the host's addHuman");
  assert.match(r.cookie, /^studio_person=rosa-diaz~[0-9a-f]{16}; Path=\/; HttpOnly; SameSite=Lax/, "this browser's Viewing as");
  const after = await h.read(r.cookie.split(";")[0]);
  assert.deepEqual(after.people, [{ id: "rosa-diaz", name: "Rosa Díaz" }]);
  assert.equal(after.person, "rosa-diaz", "Needs you shows them"); assert.equal(after.source, "chosen");
  assert.equal(after.addSelf, undefined, "set up: no Add me");
});

test("it refuses, adding no one: with someone already set up, a bad name, and the rig failing", async (t) => {
  const someone = await host(t, { humans: [{ entityId: "sam", displayName: "Sam" }] });
  const s = await someone.self({ name: "Rosa" });
  assert.equal(s.status, 409); assert.equal(s.body.why, SELF_WORDS.someone); assert.deepEqual(someone.adds, []);
  assert.equal((await someone.read()).addSelf, undefined);
  const bad = await host(t);
  for (const name of ["", "   ", "x".repeat(61), 42, null]) {
    const b = await bad.self({ name });
    assert.equal(b.status, 400, JSON.stringify(name)); assert.equal(b.body.why, SELF_WORDS.badName);
  }
  assert.deepEqual(bad.adds, []);
  const rig = await host(t, { addHuman: async () => { throw new Error("entity rosa already exists."); } });
  const f = await rig.self({ name: "Rosa" });
  assert.equal(f.status, 502); assert.equal(f.body.why, "You weren't added: entity rosa already exists.");
  assert.equal(f.cookie, "", "no view set for a person Core doesn't have");
});

test("the name and the id: trimmed, one line, 1-60 characters; the id a slug of it that passes Core's rule, else 'me'", () => {
  assert.equal(nameOf("  Rosa \n Díaz "), "Rosa Díaz"); assert.equal(nameOf("x".repeat(60)), "x".repeat(60));
  for (const v of ["", " ", "x".repeat(61), undefined, 7]) assert.equal(nameOf(v), null, String(v));
  assert.equal(idOfName("Rosa Díaz"), "rosa-diaz"); assert.equal(idOfName("Ana.Silva_2"), "ana-silva-2");
  assert.equal(idOfName("李雷"), "me"); assert.equal(idOfName("---"), "me");
});

test("the prefill: Linux's GECOS full name, macOS's id -F; never the login name standing in; never failing", async () => {
  const passwd = "root:x:0:0:root:/root:/bin/bash\nrosa:x:1000:1000:Rosa Díaz,,,:/home/rosa:/bin/bash\nops:x:1001:1001:ops:/home/ops:/bin/sh\nbare:x:1002:1002::/home/bare:/bin/sh\n";
  assert.equal(fullNameFrom({ platform: "linux", user: "rosa", passwd }), "Rosa Díaz");
  assert.equal(fullNameFrom({ platform: "linux", user: "ops", passwd }), "", "a GECOS that only repeats the login name");
  assert.equal(fullNameFrom({ platform: "linux", user: "bare", passwd }), "", "no GECOS");
  assert.equal(fullNameFrom({ platform: "linux", user: "nobody-here", passwd }), "");
  assert.equal(fullNameFrom({ platform: "darwin", user: "rosa", idF: "Rosa Díaz\n" }), "Rosa Díaz");
  assert.equal(fullNameFrom({ platform: "darwin", user: "rosa", idF: "rosa\n" }), "", "id -F with no full name gives the login name");
  assert.equal(fullNameFrom({ platform: "win32", user: "rosa" }), "");
  assert.equal(await ownFullName({ platform: "linux", userInfo: () => ({ username: "rosa" }), readPasswd: async () => passwd }), "Rosa Díaz");
  assert.equal(await ownFullName({ platform: "darwin", userInfo: () => ({ username: "rosa" }), runIdF: async () => { throw new Error("no id"); } }), "", "an error: no prefill");
  assert.equal(await ownFullName({ platform: "linux", userInfo: () => { throw new Error("no user"); } }), "");
});

const outcome = (/** @type {any} */ r) => peopleOutcome(r);
test("the page: Add me only when no one is set up, in place of the Viewing as line", () => {
  const h = toHtml(peopleTpl({ network: "", invite: "", owner: false, people: outcome({ people: [], addSelf: { suggest: "Rosa Díaz" } }) }));
  assert.match(h, new RegExp(`<p class="v2-sub" data-add-me-ask>${ADD_ME_WORDS.ask.replace(/[?.]/g, "\\$&")}</p><form class="or-form" data-add-me novalidate>`));
  assert.match(h, /<label for="pp-add-me-name">Your name<\/label><input class="or-input" id="pp-add-me-name" name="name" type="text" autocomplete="name" maxlength="60" required value="Rosa Díaz">/);
  assert.match(h, /<button class="or-btn primary" type="submit">Add me<\/button>/);
  assert.doesNotMatch(h, /Viewing as/, "no pointer to a menu of no one");
  assert.equal(ADD_ME_WORDS.ask, "Who uses this Studio? Add your name so your agents know who they're asking.");
  assert.equal(ADD_ME_WORDS.done("Rosa"), "You're on People as Rosa. When your agents need you, it shows in Needs you.");
  assert.doesNotMatch(h, new RegExp(PWORDS.hereEmpty), "Add me says it; no empty list under it");
  // No addSelf from the host: People's own empty line, and no Viewing as line with no one to choose.
  const none = toHtml(peopleTpl({ network: "", invite: "", owner: false, people: outcome({ people: [] }) }));
  assert.doesNotMatch(none, /data-add-me/); assert.match(none, new RegExp(PWORDS.hereEmpty)); assert.doesNotMatch(none, /Viewing as/);
  // Two people: the Viewing as line, as People shows it, and no Add me.
  const two = toHtml(peopleTpl({ network: "", invite: "", owner: false, people: outcome({ people: [{ id: "a", name: "A" }, { id: "b", name: "B" }], addSelf: { suggest: "" } }) }));
  assert.doesNotMatch(two, /data-add-me/); assert.match(two, new RegExp(PWORDS.viewingHow));
  // Someone set up: no form.
  assert.doesNotMatch(toHtml(peopleTpl({ network: "", invite: "", owner: false, people: outcome({ people: [{ id: "sam", name: "Sam" }] }) })), /data-add-me/);
  // Pressed, and a refusal.
  const busy = toHtml(peopleTpl({ network: "", invite: "", owner: false, people: outcome({ people: [], addSelf: { suggest: "" } }), addMe: { adding: true, line: "" } }));
  assert.match(busy, /disabled="" aria-busy="true">Adding…<\/button>/);
  assert.match(toHtml(peopleTpl({ network: "", invite: "", owner: false, people: outcome({ people: [], addSelf: { suggest: "" } }), addMe: { adding: false, line: SELF_WORDS.someone } })), /data-add-me-said>Someone is already set up/);
});

test("Add me on the page: posts the name, then says it's done and lists the person", async () => {
  const posts = [];
  let list = /** @type {any[]} */ ([]);
  const ctx = { href: () => "/", has: () => false, cloud: {}, person: null, store: { get: () => null, set() {} },
    api: async (/** @type {string} */ p, /** @type {any} */ o) => {
      if (p === "/api/studio/people/self") { posts.push(o.body); list = [{ id: "rosa", name: o.body.name }]; return { ok: true, person: "rosa", name: o.body.name }; }
      if (p === "/api/studio/people") return { people: list, ...(list.length ? {} : { addSelf: { suggest: "Rosa" } }) };
      return { ok: false };
    } };
  const listeners = /** @type {Record<string, Function[]>} */ ({});
  const el = fakeEl({ innerHTML: "", addEventListener() {}, querySelector: () => null });
  const make = el.ownerDocument.createElement;
  el.ownerDocument.createElement = () => Object.assign(make(), { addEventListener: (/** @type {string} */ ty, /** @type {Function} */ fn) => { (listeners[ty] ??= []).push(fn); }, querySelector: () => null });
  const ac = new AbortController();
  await people.main(el, {}, ctx, ac.signal);
  assert.match(el.innerHTML, /data-add-me/);
  const form = { querySelector: () => ({ value: " Rosa " }) };
  for (const fn of listeners.submit ?? []) await fn({ target: { closest: (/** @type {string} */ s) => (s === "[data-add-me]" ? form : null) }, preventDefault() {} });
  ac.abort();
  assert.deepEqual(posts, [{ name: "Rosa" }]);
  assert.match(el.innerHTML, /<p class="or-notice" role="status" data-add-me-done>You(?:&#39;|')re on People as Rosa\. When your agents need you, it shows in Needs you\.<\/p>/);
  assert.doesNotMatch(el.innerHTML, /data-add-me /, "the form is gone");
  assert.match(el.innerHTML, /data-person="m:rosa"/, "People lists them");
});

test("someone set up first (another tab): the page reads People again, the form goes, they show, with the plain line", async () => {
  assert.equal(SELF_WORDS.someone, "Someone is already set up on this Studio."); assert.equal(ADD_ME_WORDS.someone, SELF_WORDS.someone);
  let list = /** @type {any[]} */ ([]);
  const ctx = { href: () => "/", has: () => false, cloud: {}, person: null, store: { get: () => null, set() {} },
    // The REAL ctx.api (web/shell/api.mjs) over a fetch stub that answers as the host does, so the 409's reason has to survive api()'s
    // error path (a stub of ctx.api once hid that it was dropped).
    api: (/** @type {string} */ p, /** @type {any} */ init) => api(p, init, { retries: [] }) };
  const json = (/** @type {number} */ status, /** @type {any} */ body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const realFetch = globalThis.fetch;
  globalThis.fetch = /** @type {any} */ (async (/** @type {string} */ p) => {
    if (String(p).endsWith("/api/studio/people/self")) { list = [{ id: "sam", name: "Sam" }]; return json(409, { ok: false, why: SELF_WORDS.someone, reason: "someone" }); }
    if (String(p).endsWith("/api/studio/people")) return json(200, { people: list, ...(list.length ? {} : { addSelf: { suggest: "" } }) });
    return json(404, { ok: false });
  });
  test.after(() => { globalThis.fetch = realFetch; });
  const listeners = /** @type {Record<string, Function[]>} */ ({});
  const el = fakeEl({ innerHTML: "", addEventListener() {}, querySelector: () => null });
  const make = el.ownerDocument.createElement;
  el.ownerDocument.createElement = () => Object.assign(make(), { addEventListener: (/** @type {string} */ ty, /** @type {Function} */ fn) => { (listeners[ty] ??= []).push(fn); }, querySelector: () => null });
  const ac = new AbortController();
  await people.main(el, {}, ctx, ac.signal);
  const form = { querySelector: () => ({ value: "Rosa" }) };
  for (const fn of listeners.submit ?? []) await fn({ target: { closest: (/** @type {string} */ s) => (s === "[data-add-me]" ? form : null) }, preventDefault() {} });
  ac.abort();
  assert.match(el.innerHTML, /<p class="or-notice" role="status" data-add-me-someone>Someone is already set up on this Studio\.<\/p>/);
  assert.doesNotMatch(el.innerHTML, /data-add-me |data-add-me-said|Viewing as in the account menu/, "the form is gone, and no pointer to a chooser");
  assert.match(el.innerHTML, /data-person="m:sam"/, "they show");
});

test("two tabs at once: they run in turn, so one person is added and the other tab hears someone is set up", async (t) => {
  let release = () => {}; const gate = new Promise((r) => { release = () => r(undefined); });
  const humans = /** @type {any[]} */ ([]), adds = /** @type {any[]} */ ([]);
  const h = await host(t, { humans, addHuman: async (id, name) => { await gate; adds.push({ id, name }); humans.push({ entityId: id, displayName: name }); } });
  const one = h.self({ name: "Rosa" }), two = h.self({ name: "Sam" });
  await new Promise((r) => setTimeout(r, 30)); release();
  const [a, b] = await Promise.all([one, two]);
  assert.deepEqual([a.status, b.status], [200, 409]); assert.equal(b.body.reason, "someone");
  assert.deepEqual(adds, [{ id: "rosa", name: "Rosa" }], "one person, not two");
});

test("the rig says the same person already exists, and Core lists them: that's done, with the view set", async (t) => {
  const humans = /** @type {any[]} */ ([]);
  const h = await host(t, { humans, addHuman: async (id, name) => { humans.push({ entityId: id, displayName: name }); throw new Error(`entity ${id} already exists`); } });
  const r = await h.self({ name: "Rosa" });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.deepEqual(r.body, { ok: true, person: "rosa", name: "Rosa" });
  assert.match(r.cookie, /^studio_person=rosa~[0-9a-f]{16}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=31536000$/);
  // A failure that left no person stays a failure (the earlier test's rig failure).
});

test("one cookie writer: Add me and the account menu's Viewing as set the same cookie, and clearing it is the same too", async (t) => {
  const h = await host(t, { humans: [{ entityId: "sam", displayName: "Sam" }] });
  const set = await h.pick("sam");
  assert.equal(set.status, 200); assert.match(set.cookie, /^studio_person=sam~[0-9a-f]{16}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=31536000$/);
  const clear = await h.pick(null);
  assert.equal(clear.cookie, "studio_person=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0");
  const host_ = (await import("node:fs")).readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  assert.equal((host_.match(/"set-cookie": cookie \}/g) ?? []).length, 1, "one place writes the view cookie");
  assert.doesNotMatch(host_, /"set-cookie": `\$\{PICK\}=/, "no route writes it on its own");
  assert.equal((host_.match(/await setPick\(res, req, /g) ?? []).length, 3, "Add me, and the pick and its clearing");
});

test("ctx.api keeps a host's short machine reason on an error answer, and drops anything else", async () => {
  const realFetch = globalThis.fetch;
  try {
    const answer = (/** @type {any} */ body) => { globalThis.fetch = /** @type {any} */ (async () => new Response(JSON.stringify(body), { status: 409, headers: { "content-type": "application/json" } })); };
    answer({ ok: false, why: "x", reason: "someone" });
    assert.equal((await api("/api/studio/people/self", { method: "POST", body: {} }, { retries: [] })).reason, "someone");
    for (const bad of ["Someone is set up", "x".repeat(41), 7, "<b>"]) {
      answer({ ok: false, why: "x", reason: bad });
      assert.equal((await api("/api/studio/people/self", { method: "POST", body: {} }, { retries: [] })).reason, undefined, String(bad));
    }
  } finally { globalThis.fetch = realFetch; }
});
