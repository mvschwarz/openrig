// Behind a door (server/door.md): what a page holds across being signed out and signed back in. An older answer never undoes a newer
// sign-out; a later info read names the person the door admits now, and whether a door is in front; the door's own Invite people link
// leaves the page; a question's signed-out line goes when the person is back; and a card's reply and its question, like its answer,
// are kept in this browser as they're written, so the door's sign-in or renew navigation gives them back. Invented data only.
import test from "node:test";
import assert from "node:assert/strict";
// Loaded before the document stub below, as the other Needs you tests load it (lit reads the document when it loads).
import * as needsMod from "../web/places/needs/index.mjs";
import { fakeEl } from "./browser/tpl-string.mjs";
const { signedBackIn, readWords, writeWords, clearDraft } = needsMod;

const real = globalThis.fetch;
test.after(() => { globalThis.fetch = real; });
globalThis.document = globalThis.document ?? { cookie: "" };
const { api } = await import("../web/shell/api.mjs");
const S = await import("../web/shell/session.mjs");
const { accountHtml, mergeDoorInfo } = await import("../web/shell/frame.mjs");

const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const refused = () => json(403, { ok: false, why: "This machine isn't open to you.", reason: "door_refused" }, { "x-openrig-refused": "door" });

test("an older request's success never signs the page back in after a newer one was refused; a newer success does", async () => {
  S.setBehindDoor(true);
  globalThis.fetch = async () => json(200, { ok: true });
  await api("/api/x");
  assert.equal(S.isSignedOut(), false);
  // The first request is slow; the second is refused by the door first; then the first's success arrives.
  /** @type {(r: Response) => void} */ let finishFirst = () => {};
  globalThis.fetch = () => new Promise((resolve) => { finishFirst = resolve; });
  const first = api("/api/slow");
  globalThis.fetch = async () => refused();
  assert.equal((await api("/api/answer", { method: "POST", body: {} })).signedOut, true);
  assert.equal(S.isSignedOut(), true);
  finishFirst(json(200, { ok: true }));
  await first;
  assert.equal(S.isSignedOut(), true, "the older success says nothing about the session after the refusal");
  // And the other way round: an older refusal arriving after a newer success doesn't sign the page out again.
  /** @type {(r: Response) => void} */ let finishOld = () => {};
  globalThis.fetch = () => new Promise((resolve) => { finishOld = resolve; });
  const old = api("/api/old");
  globalThis.fetch = async () => json(200, { ok: true });
  await api("/api/new");
  assert.equal(S.isSignedOut(), false, "a request sent after the refusal came back admitted");
  finishOld(refused());
  assert.equal((await old).signedOut, true, "its own answer still says it was refused");
  assert.equal(S.isSignedOut(), false);
  S.setBehindDoor(false);
});

test("a later info read names the person the door admits now, and whether a door is in front", () => {
  const was = { workspace: "w", me: { email: "ada@example.test", name: "Ada" }, door: true, signOut: "/door/sign-out" };
  assert.deepEqual(mergeDoorInfo(was, { ...was }), { info: was, changed: false });
  const bob = mergeDoorInfo(was, { me: { email: "bob@example.test" }, door: true, signOut: "/door/sign-out" });
  assert.equal(bob.changed, true);
  assert.deepEqual(bob.info.me, { email: "bob@example.test" });
  assert.equal(bob.info.workspace, "w", "the rest of the page's info stays as it was");
  // A first read that failed left no door flag; a later good one that names the door sets it.
  const later = mergeDoorInfo({ workspace: "w" }, { door: true, me: { email: "ada@example.test" } });
  assert.equal(later.info.door, true);
  // A read with no door any more drops it, and its links with it.
  const gone = mergeDoorInfo(was, { me: { name: "Owner" } });
  assert.equal(gone.info.door, undefined); assert.equal(gone.info.signOut, undefined);
});

test("Invite people at the door's own path leaves the page (a full navigation), as a URL elsewhere does", () => {
  const menu = accountHtml({ email: "ada@example.test", invite: "/door/invite" });
  assert.match(menu, /<a role="menuitem" href="\/door\/invite" target="_self">Invite people<\/a>/);
});

test("signed back in: a question's signed-out line goes, the words stay; an answer's signed-out note goes; other lines stay", () => {
  const notes = new Map([
    ["thread:a", { msgs: [{ from: "me", text: "hi" }], status: "You've been signed out, so your question wasn't sent. It's still here. Sign in, then press Ask again.", warn: true, signedOut: true }],
    ["thread:b", { status: "Write your question first.", warn: true }],
    ["card-1", { outcome: "signedout" }],
    ["card-2", { outcome: "refused", why: "no" }],
    ["tdraft:a", "the question"],
  ]);
  signedBackIn(notes);
  assert.deepEqual(notes.get("thread:a"), { msgs: [{ from: "me", text: "hi" }], status: null, warn: false, signedOut: false });
  assert.deepEqual(notes.get("thread:b"), { status: "Write your question first.", warn: true });
  assert.equal(notes.has("card-1"), false);
  assert.deepEqual(notes.get("card-2"), { outcome: "refused", why: "no" });
  assert.equal(notes.get("tdraft:a"), "the question");
});

// This browser's storage, as Needs you keeps a card's draft in it (writeDraft).
const mem = new Map();
const useStorage = () => { mem.clear(); globalThis.localStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k),
  key: (n) => [...mem.keys()][n] ?? null, get length() { return mem.size; } }; globalThis.location = { pathname: "/needs", search: "", origin: "https://studio.example.test" };
  globalThis.CSS = globalThis.CSS ?? { escape: (x) => x }; };
const card = (id) => ({ id, title: "Print layout", revision: "r-1", layer: "current", open: true, assignee: { kind: "you", address: "ada@external" },
  from: { kind: "agent", name: "writer", address: "writer@team" }, ask: { intent: "decision", questions: [], answers: {} } });

test("a card's reply and question are kept in this browser as they're written, and go once the reply is confirmed", () => {
  useStorage();
  const it = card("qitem-kept-words");
  writeWords(it, "reply", "Use A4, please"); writeWords(it, "question", "Which printer?");
  assert.equal(readWords(it, "reply"), "Use A4, please"); assert.equal(readWords(it, "question"), "Which printer?");
  writeWords(it, "question", "  ");
  assert.equal(readWords(it, "question"), "", "emptied: nothing kept");
  clearDraft(it);
  assert.equal(readWords(it, "reply"), "", "a confirmed answer takes the card's reply with its draft");
  assert.equal(mem.size, 0);
});

test("the page keeps what's typed in a reply or question box, and a reply kept from before comes back open on the next page", async () => {
  useStorage();
  const it = card("qitem-door-words");
  const ctx = { api: async () => ({ known: true, viewKey: "v-1", items: [it], counts: { current: 1 }, workstreams: [], unregistered: [], none: 1, canWrite: true, canAnswer: true }),
    href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} } };
  const mk = () => fakeEl({ innerHTML: "", listeners: {}, contains: () => true, querySelectorAll: () => [], addEventListener(t, fn) { this.listeners[t] = fn; }, querySelector: () => null });
  const settle = async () => { for (let n = 0; n < 30; n++) await new Promise((r) => setTimeout(r, 0)); };
  const first = mk();
  await needsMod.default.main(first, { layer: "current", stream: "all", open: it.id }, ctx, new AbortController().signal); await settle();
  assert.match(first.innerHTML, new RegExp(`data-note-box="${it.id}"[^>]*hidden`), "no reply being written: its box is folded");
  const typed = (sel, box) => first.listeners.input({ target: { closest: (s) => (s === sel ? box : null) } });
  typed("textarea[data-reply]", { dataset: { reply: it.id }, value: "Use A4, please" });
  typed("textarea[data-tq]", { dataset: { tq: it.id }, value: "Which printer?" });
  assert.equal(readWords(it, "reply"), "Use A4, please"); assert.equal(readWords(it, "question"), "Which printer?");
  // The next page (after Sign in, or a renew's reload): a fresh copy of Needs you (nothing carried in its memory), with only this
  // browser's storage. The reply is back in its box, open.
  const fresh = await import(`../web/places/needs/index.mjs?next-page=${Date.now()}`);
  const next = mk();
  await fresh.default.main(next, { layer: "current", stream: "all", open: it.id }, ctx, new AbortController().signal); await settle();
  assert.doesNotMatch(next.innerHTML, new RegExp(`data-note-box="${it.id}"[^>]*hidden`), "the kept reply opens its box");
  // And with nothing kept, a fresh page's box is folded: it's the kept words that open it.
  useStorage();
  const bare = await import(`../web/places/needs/index.mjs?bare-page=${Date.now()}`);
  const third = mk();
  await bare.default.main(third, { layer: "current", stream: "all", open: it.id }, ctx, new AbortController().signal); await settle();
  assert.match(third.innerHTML, new RegExp(`data-note-box="${it.id}"[^>]*hidden`));
});

test("a Decline the door refuses as signed out keeps its reason, in its open box, for the Decline after signing in", async () => {
  useStorage();
  const it = card("qitem-decline-kept");
  const ctx = { api: async (_p, o) => (o?.method === "POST" ? { ok: false, status: 403, signedOut: true, why: "This machine isn't open to you." }
    : { known: true, viewKey: "v-1", items: [it], counts: { current: 1 }, workstreams: [], unregistered: [], none: 1, canWrite: true, canAnswer: true }),
    href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} } };
  const mod = await import(`../web/places/needs/index.mjs?decline=${Date.now()}`);
  const reason = { value: "Wait for the review" };
  const e = fakeEl({ innerHTML: "", listeners: {}, contains: () => true, querySelectorAll: () => [], addEventListener(t, fn) { this.listeners[t] = fn; },
    querySelector: (q) => (q.startsWith("input[data-reason=") ? reason : null) });
  const settle = async () => { for (let n = 0; n < 30; n++) await new Promise((r) => setTimeout(r, 0)); };
  await mod.default.main(e, { layer: "current", stream: "all", open: it.id }, ctx, new AbortController().signal); await settle();
  assert.match(e.innerHTML, new RegExp(`data-wd="${it.id}"[^>]*hidden`), "folded until More ways to answer opens it");
  await e.listeners.click({ target: { closest: () => ({ disabled: false, textContent: "", setAttribute() {}, matches: () => false, dataset: { withdraw: it.id } }), matches: () => false } });
  await settle();
  assert.doesNotMatch(e.innerHTML, new RegExp(`data-wd="${it.id}"[^>]*hidden`), "drawn again open");
  assert.match(e.innerHTML, /data-reason="qitem-decline-kept"[^>]*value="Wait for the review"|value="Wait for the review"[^>]*data-reason="qitem-decline-kept"/);
  // Sign in leaves the page (location.assign): the next page, a fresh copy with only this browser's storage, has the reason back in its
  // open box.
  const next = await import(`../web/places/needs/index.mjs?decline-next=${Date.now()}`);
  const n2 = fakeEl({ innerHTML: "", listeners: {}, contains: () => true, querySelectorAll: () => [], addEventListener(t, fn) { this.listeners[t] = fn; }, querySelector: () => null });
  await next.default.main(n2, { layer: "current", stream: "all", open: it.id }, ctx, new AbortController().signal); await settle();
  assert.doesNotMatch(n2.innerHTML, new RegExp(`data-wd="${it.id}"[^>]*hidden`), "open again after the sign-in");
  assert.match(n2.innerHTML, /data-reason="qitem-decline-kept"[^>]*value="Wait for the review"|value="Wait for the review"[^>]*data-reason="qitem-decline-kept"/);
  // Declined once signed in: the kept reason goes.
  clearDraft(it); assert.equal(readWords(it, "decline"), "");
});
