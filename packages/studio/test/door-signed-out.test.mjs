// Behind a door (server/door.md): a page that has been signed out says so in one band and keeps what the person wrote; the door's renew
// answer reloads the page once, never in a loop; the account menu offers Sign out and Invite people only when the door names them. A
// Studio with no door never shows any of this. Invented data only.
import test from "node:test";
import assert from "node:assert/strict";

const real = globalThis.fetch;
test.after(() => { globalThis.fetch = real; });
globalThis.document = globalThis.document ?? { cookie: "" };
const { api } = await import("../web/shell/api.mjs");
const S = await import("../web/shell/session.mjs");
const { renewOnce, isRenew, RENEW_GAP_MS, RENEW_CLOSE } = await import("../web/shell/renew.mjs");
const { accountHtml, siteLinks, WORDS } = await import("../web/shell/frame.mjs");
const { termConnection } = await import("../web/places/agents/term-socket.mjs");

const answer = (status, body, headers = {}) => { globalThis.fetch = async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } }); };
const changes = () => { let n = 0; S.session.addEventListener("change", () => { n++; }); return () => n; };

test("the approved words, exactly", () => {
  assert.equal(S.SIGNED_OUT.band, "You've been signed out of this Studio. Sign in to answer anything here.");
  assert.equal(S.SIGNED_OUT.signIn, "Sign in");
  assert.equal(S.SIGNED_OUT.lead, "You've been signed out, so your answer wasn't sent.");
  assert.equal(S.SIGNED_OUT.leadReply, "You've been signed out, so your reply wasn't sent.");
  assert.equal(S.SIGNED_OUT.rest("Decide"), "It's still here. Sign in, then press Decide again.");
  assert.equal(S.SIGNED_OUT.rest("Send"), "It's still here. Sign in, then press Send again.");
});

test("a door's refusal signs the page out and keeps the answer's own words; a good answer signs it back in", async () => {
  const flips = changes();
  S.setBehindDoor(false);
  answer(403, { ok: false, why: "This machine isn't open to you.", reason: "door_refused" }, { "x-openrig-refused": "door" });
  const r = await api("/api/places/needs/answer", { method: "POST", body: { id: "x" } });
  assert.equal(r.signedOut, true); assert.equal(r.status, 403); assert.equal(r.why, "This machine isn't open to you.");
  assert.equal(S.isSignedOut(), true, "the host's door mark alone is enough: only a door sets it");
  assert.equal(flips(), 1);
  // Another refused answer doesn't flip it again; a refusal that isn't the door's (a 409, say) doesn't clear it.
  await api("/api/x"); answer(409, { ok: false, why: "changed" }); await api("/api/x");
  assert.equal(S.isSignedOut(), true); assert.equal(flips(), 1);
  answer(200, { ok: true });
  assert.deepEqual(await api("/api/x"), { ok: true });
  assert.equal(S.isSignedOut(), false); assert.equal(flips(), 2);
});

test("not signed out: the door not answering just now (503), or a refusal with no door mark", async () => {
  S.setBehindDoor(true);
  answer(503, { ok: false, why: "This machine's sign-in isn't answering just now. Try again in a moment." }, { "x-openrig-refused": "door" });
  assert.equal((await api("/api/x")).signedOut, undefined);
  answer(403, { ok: false, why: "That page isn't one of this machine's apps." });
  assert.equal((await api("/api/x")).signedOut, undefined);
  assert.equal(S.isSignedOut(), false);
});

test("a 401 of the sign-in shape is being signed out only behind a door; with no door, never", async () => {
  S.setBehindDoor(false);
  answer(401, { ok: false, why: "Sign in to this Studio first." });
  assert.equal((await api("/api/x")).signedOut, undefined, "no door: an app's own 401 never signs the Studio out");
  assert.equal(S.isSignedOut(), false);
  S.setBehindDoor(true);
  answer(401, { ok: false, why: "Something else." });
  assert.equal((await api("/api/x")).signedOut, undefined, "a 401 of another shape isn't one");
  answer(401, { ok: false, why: "Sign in to this Studio first." });
  assert.equal((await api("/api/x")).signedOut, true);
  assert.equal(S.isSignedOut(), true);
  answer(200, { ok: true }); await api("/api/x");
  assert.equal(S.isSignedOut(), false);
  S.setBehindDoor(false);
});

test("a 403 the door itself marks closed, with the sign-in shape, is being signed out behind a door (signed out elsewhere); renew, another shape or no door isn't", async () => {
  S.setBehindDoor(true);
  answer(403, { ok: false, why: "Sign in to this machine first." }, { "x-openrig-front-door": "closed" });
  const r = await api("/api/places/needs/items");
  assert.equal(r.signedOut, true); assert.equal(r.status, 403);
  assert.equal(S.isSignedOut(), true);
  answer(200, { ok: true }); await api("/api/x");
  assert.equal(S.isSignedOut(), false);
  answer(403, { ok: false, error: "Open your Studio to use its controls." }, { "x-openrig-front-door": "closed" });
  assert.equal((await api("/api/x")).signedOut, undefined, "another site's page refused: not a sign-out");
  answer(403, { ok: false, why: "Sign in to this machine first." }, { "x-openrig-front-door": "renew" });
  assert.equal((await api("/api/x")).signedOut, undefined, "renew reloads instead");
  answer(503, { ok: false, why: "Sign in later.", retry: true }, { "x-openrig-front-door": "unavailable" });
  assert.equal((await api("/api/x")).signedOut, undefined);
  S.setBehindDoor(false);
  answer(403, { ok: false, why: "Sign in to this machine first." }, { "x-openrig-front-door": "closed" });
  assert.equal((await api("/api/x")).signedOut, undefined, "no door: never");
  assert.equal(S.isSignedOut(), false);
});

test("the band: drawn before the page while signed out, gone when signed in again", () => {
  // A stand-in for the shell: what keepSignedOutBand reads and writes.
  const kids = [];
  const vmain = { insertAdjacentHTML: (where, html) => { assert.equal(where, "beforebegin"); kids.push(html); } };
  const sh = { querySelector: (sel) => (sel === ":scope > .vmain" ? vmain : sel === ":scope > .sob" && kids.length ? { remove: () => kids.pop() } : null) };
  S.keepSignedOutBand(() => sh);
  assert.equal(S.signedOutBand(), "");
  S.setSignedOut(true);
  assert.equal(kids.length, 1);
  assert.match(kids[0], /data-signed-out/);
  assert.match(kids[0], /You&#39;ve been signed out of this Studio\. Sign in to answer anything here\./);
  assert.match(kids[0], /<button class="or-btn small" type="button" data-signin>Sign in<\/button>/);
  S.setSignedOut(false);
  assert.equal(kids.length, 0);
});

test("Sign in goes to this same page on this origin, so the door signs the person in and brings them back", () => {
  const to = [];
  S.signIn({ pathname: "/needs", search: "?open=a", assign: (u) => to.push(u) });
  S.signIn({ pathname: "//elsewhere.example.test/x", search: "", assign: (u) => to.push(u) });
  assert.deepEqual(to, ["/needs?open=a", "/elsewhere.example.test/x"]);
});

test("renew: the door's renew answer reloads once, and not again within the guard; nothing else reloads", async () => {
  const mem = new Map(), store = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  let reloads = 0; const loc = { reload: () => { reloads++; } };
  assert.equal(renewOnce({ loc, store, now: 1_000_000 }), true);
  assert.equal(renewOnce({ loc, store, now: 1_000_000 + RENEW_GAP_MS - 1 }), false, "a second renew inside the guard doesn't reload: no loop");
  assert.equal(renewOnce({ loc, store, now: 1_000_000 + RENEW_GAP_MS }), true);
  assert.equal(reloads, 2);
  assert.equal(renewOnce({ loc, store: null }), false, "a page that can't remember never reloads by itself");
  const head = (h) => ({ status: 403, headers: new Headers(h) });
  assert.equal(isRenew(head({ "x-openrig-front-door": "renew" })), true);
  assert.equal(isRenew(head({ "x-openrig-refused": "door" })), false);
  assert.equal(isRenew({ status: 401, headers: new Headers({ "x-openrig-front-door": "renew" }) }), false);
  // Through ctx.api: one reload for a burst of renew answers (sessionStorage in a browser; a stand-in here).
  globalThis.sessionStorage = store; mem.clear();
  globalThis.location = /** @type {any} */ ({ reload: () => { reloads++; }, origin: "https://studio.example.test" });
  reloads = 0;
  answer(403, { ok: false, why: "renew" }, { "x-openrig-front-door": "renew" });
  for (let n = 0; n < 3; n++) await api("/api/x");
  assert.equal(reloads, 1);
  answer(403, { ok: false, why: "no" }); mem.clear(); await api("/api/x");
  assert.equal(reloads, 1, "a plain 403 never reloads");
});

test("a terminal socket closed with 4005 reloads once; any other close is 'down'", () => {
  const run = (code, renew) => {
    const states = [], ws = {}; const term = { options: {}, blur() {}, focus() {}, onData() {}, write() {} };
    termConnection({ connect: () => ws, term, typing: true, onState: (s) => states.push(s), renew });
    ws.onclose({ code, reason: "" });
    return { states, stdinOff: term.options.disableStdin === true };
  };
  let asked = 0;
  const renewed = run(RENEW_CLOSE, () => { asked++; return true; });
  assert.deepEqual(renewed.states, ["connecting"], "reloading: not 'down'");
  assert.equal(renewed.stdinOff, true); assert.equal(asked, 1);
  assert.deepEqual(run(RENEW_CLOSE, () => false).states, ["connecting", "down"], "the guard refused: down like any close");
  asked = 0;
  assert.deepEqual(run(1006, () => { asked++; return true; }).states, ["connecting", "down"]);
  assert.equal(asked, 0);
});

test("Sign out: on this origin it POSTs and then goes to /; elsewhere it goes there; a failure says so and stays", async () => {
  const calls = [], went = [], said = [];
  const ok = async (u, init) => { calls.push([u, init.method, init.redirect, init.credentials]); return { type: "opaqueredirect", status: 0 }; };
  assert.equal(await S.signOut(null, { to: "/door/sign-out", fetchImpl: ok, go: (u) => went.push(u), origin: "https://studio.example.test" }), true);
  assert.deepEqual(calls, [["/door/sign-out", "POST", "manual", "same-origin"]]);
  assert.deepEqual(went, ["/"]);
  // An https URL at this same origin is POSTed too; one at another origin is a navigation there, with no POST.
  await S.signOut(null, { to: "https://studio.example.test/out", fetchImpl: ok, go: (u) => went.push(u), origin: "https://studio.example.test" });
  assert.equal(calls.at(-1)[0], "https://studio.example.test/out");
  calls.length = 0;
  await S.signOut(null, { to: "https://signin.example.test/out", fetchImpl: ok, go: (u) => went.push(u), origin: "https://studio.example.test" });
  assert.deepEqual(calls, []); assert.equal(went.at(-1), "https://signin.example.test/out");
  // A failed POST: the button comes back and the words say so; the page stays.
  const btn = { disabled: false }; went.length = 0;
  assert.equal(await S.signOut(/** @type {any} */ (btn), { to: "/out", fetchImpl: async () => ({ type: "basic", status: 500 }), go: (u) => went.push(u), say: (w) => said.push(w), origin: "https://studio.example.test" }), false);
  assert.equal(btn.disabled, false); assert.deepEqual(went, []); assert.deepEqual(said, ["Signing out didn't finish. Try again."]);
  // Nothing usable configured: nothing happens.
  assert.equal(await S.signOut(null, { to: "//elsewhere.example.test", fetchImpl: ok, go: (u) => went.push(u) }), false);
  assert.deepEqual(went, []);
});

test("the account menu: the admitted person's email; Sign out and Invite people only when the door names them", () => {
  const plain = accountHtml({ name: "Owner", links: { account: "", help: "", networks: "", plan: "" } });
  assert.match(plain, /data-menu-email>Owner</);
  assert.doesNotMatch(plain, /data-signout/); assert.doesNotMatch(plain, /Invite people/);
  const behind = accountHtml({ email: "ada@example.test", name: "Ada", links: { account: "", help: "", networks: "", plan: "" }, signOut: true, invite: "https://people.example.test/invite" });
  assert.match(behind, /data-menu-email>ada@example\.test</);
  assert.match(behind, /<button role="menuitem" type="button" data-signout>Sign out<\/button>/);
  // The door's own page: a full navigation (target="_self"), never the Studio router, at a URL elsewhere as at a path here.
  assert.match(behind, /<a role="menuitem" href="https:\/\/people\.example\.test\/invite" target="_self">Invite people<\/a>/);
  assert.equal(WORDS.invitePeople, "Invite people"); assert.equal(WORDS.signOut, "Sign out");
  // An invite the page can't use is left out.
  assert.doesNotMatch(accountHtml({ email: "a@example.test", invite: "javascript:alert(1)" }), /Invite people/);
  assert.doesNotMatch(accountHtml({ email: "a@example.test", invite: "//elsewhere.example.test" }), /Invite people/);
  // An https URL not written as one ("https:host/..."): the browser would read it as a path on this Studio.
  assert.doesNotMatch(accountHtml({ email: "a@example.test", invite: "https:people.example.test/i" }), /Invite people/);
});

test("Invite people's link: the door's when it names one, else the network's as before", () => {
  const net = { account: { href: "https://site.example.test/account?n=net1" } };
  assert.equal(siteLinks(net).invite, "https://site.example.test/account?view=people&n=net1");
  assert.equal(siteLinks({ ...net, invite: "/people/invite" }).invite, "/people/invite");
  assert.equal(siteLinks({ invite: "https://people.example.test/i" }).invite, "https://people.example.test/i");
  assert.equal(siteLinks({}).invite, "");
  assert.equal(siteLinks({ ...net, invite: "http://people.example.test/i" }).invite, "https://site.example.test/account?view=people&n=net1");
});
