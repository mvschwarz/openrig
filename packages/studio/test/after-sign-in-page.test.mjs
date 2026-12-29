import test from "node:test";
import assert from "node:assert/strict";
import { waitForConversation } from "../web/places/agents/agent-page.mjs";

const agent = () => ({ id: "lead@qa", app: "codex", capabilities: { terminal: true, conversation: false } });

test("qa: a page waiting for Conversation owns its refresh, so a changed shell cache cannot remount its Terminal", () => {
  const c = new AbortController(); let live = 0;
  waitForConversation(agent(), { live: () => live++, api: async () => ({ agents: [] }) }, c.signal, () => {});
  c.abort(); assert.equal(live, 1);
});

test("an open Codex page gains Conversation after an absent token, without navigating or replacing its open view", async () => {
  const a = agent(), c = new AbortController(); let reads = 0, updates = 0;
  const ready = new Promise((resolve) => waitForConversation(a, { api: async () => {
    reads++;
    if (reads === 1) return { ok: false, why: "temporarily unavailable" };
    if (reads === 2) return { agents: [{ id: "other@qa", capabilities: { conversation: true } }] };
    return { agents: [{ ...a, capabilities: { conversation: true } }] };
  } }, c.signal, () => { updates++; resolve(); }, { pollMs: 1, maxWaitMs: 2000 }));
  await ready; c.abort();
  assert.equal(a.capabilities.conversation, true); assert.equal(reads, 3); assert.equal(updates, 1);
});

test("leaving the page while a roster read is pending cannot add a tab to the next page", async () => {
  const a = agent(), c = new AbortController(); let release, called, updates = 0;
  const started = new Promise(r => { called = r; });
  waitForConversation(a, { api: async () => { called(); return new Promise(r => { release = r; }); } }, c.signal, () => updates++, { pollMs: 1 });
  await started; c.abort(); release({ agents: [{ ...a, capabilities: { conversation: true } }] });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(updates, 0); assert.equal(a.capabilities.conversation, false);
});

test("an established conversation and an offline Codex page add no polling; a missing token stops at its bound", async () => {
  let reads = 0; const c = new AbortController(), ctx = { api: async () => { reads++; return { agents: [] }; } };
  const ready = () => assert.fail("no conversation was confirmed");
  for (const a of [{ ...agent(), capabilities: { terminal: true, conversation: true } }, { ...agent(), capabilities: { terminal: false } }])
    waitForConversation(a, ctx, c.signal, ready, { pollMs: 1 });
  await new Promise(r => setTimeout(r, 5)); assert.equal(reads, 0);
  let clock = 0;
  waitForConversation(agent(), { api: async () => { reads++; clock = 2; return { agents: [] }; } }, c.signal, ready, { pollMs: 1, maxWaitMs: 2, now: () => clock });
  await new Promise(r => setTimeout(r, 10)); assert.equal(reads, 1); c.abort();
});

// A lead page opened BEFORE the sign-in, in another tab, had used up its window when the token came. The window now
// starts again on a sign-in announced from any tab (BroadcastChannel, else a storage event), on a return to the page, and on focus.
import { announceSignIn, SIGNIN_CHANNEL, SIGNIN_KEY } from "../web/places/agents/signin-banner.mjs";
import { readFileSync } from "node:fs";
function fakeWin() {
  const et = new EventTarget(), doc = new EventTarget(), chans = new Set(), store = new Map();
  doc.visibilityState = "visible";
  class BC { constructor(n) { this.n = n; chans.add(this); } postMessage(m) { for (const c of chans) if (c !== this && c.n === this.n) c.onmessage?.({ data: m }); } close() { chans.delete(this); } }
  return { addEventListener: et.addEventListener.bind(et), removeEventListener: et.removeEventListener.bind(et), dispatchEvent: et.dispatchEvent.bind(et),
    document: doc, BroadcastChannel: BC, localStorage: { setItem: (k, v) => store.set(k, v) }, store, chans };
}
const expired = (win) => {
  // A page whose window has run out: every read so far found no Conversation.
  let clock = 0, reads = 0, has = false; const a = agent(), c = new AbortController(); let updated = 0;
  waitForConversation(a, { api: async () => { reads++; return { agents: [{ ...a, state: "running", capabilities: { terminal: true, conversation: has } }] }; } },
    c.signal, () => updated++, { pollMs: 1, maxWaitMs: 5, now: () => clock, win });
  return { a, c, give: () => { has = true; }, tick: (n) => { clock += n; }, reads: () => reads, updated: () => updated };
};
const settle = (ms = 20) => new Promise((r) => setTimeout(r, ms));

for (const [name, fire] of [
  ["a sign-in announced in another tab (BroadcastChannel)", (win) => announceSignIn("codex", { win })],
  ["a storage event from another tab", (win) => win.dispatchEvent(Object.assign(new Event("storage"), { key: SIGNIN_KEY }))],
  ["a return to the page", (win) => { win.document.visibilityState = "visible"; win.document.dispatchEvent(new Event("visibilitychange")); }],
  ["focus", (win) => win.dispatchEvent(new Event("focus"))],
]) test(`window 10: an open page whose window ran out re-reads on ${name}`, async () => {
  const win = fakeWin(), p = expired(win);
  await settle(); p.tick(10); await settle();
  const before = p.reads(); assert.equal(p.updated(), 0);
  p.give(); fire(win); await settle();
  assert.ok(p.reads() > before, "it read again"); assert.equal(p.updated(), 1); assert.equal(p.a.capabilities.conversation, true);
  p.c.abort();
});

test("window 10: a storage event for another key, or a hidden page, starts nothing", async () => {
  const win = fakeWin(), p = expired(win);
  await settle(); p.tick(10); await settle(); const before = p.reads();
  win.dispatchEvent(Object.assign(new Event("storage"), { key: "something-else" }));
  win.document.visibilityState = "hidden"; win.document.dispatchEvent(new Event("visibilitychange"));
  await settle(); assert.equal(p.reads(), before); p.c.abort();
});

test("the page stops for good when the roster says its agent stopped", async () => {
  const win = fakeWin(), a = agent(), c = new AbortController(); let reads = 0;
  waitForConversation(a, { api: async () => { reads++; return { agents: [{ ...a, state: "exited", capabilities: { terminal: true } }] }; } }, c.signal, () => assert.fail("no conversation"), { pollMs: 1, maxWaitMs: 5000, win });
  await settle(60); assert.equal(reads, 1);
  announceSignIn("codex", { win }); win.dispatchEvent(new Event("focus")); await settle(20);
  assert.equal(reads, 1, "and a later event doesn't start it again");
  assert.equal(win.chans.size, 0, "its channel is closed once it stops (the announcer closes its own at once)"); c.abort();
});
test("follow-ups: three complete rosters without it end the window, but a later sign-in still finds it", async () => {
  // The host may answer one kept roster several times, so three 'missing' answers can be one observation of a roster from before.
  const win = fakeWin(), a = agent(), c = new AbortController(); let reads = 0, back = false, updates = 0;
  waitForConversation(a, { api: async () => { reads++; return back ? { agents: [{ ...a, state: "running", capabilities: { terminal: true, conversation: true } }] } : { agents: [] }; } },
    c.signal, () => updates++, { pollMs: 1, maxWaitMs: 5000, win });
  await settle(60); assert.equal(reads, 3, "the window ended after three"); await settle(20); assert.equal(reads, 3, "and it doesn't poll on");
  assert.equal(win.chans.size, 1, "its sign-in channel stays open");
  back = true; announceSignIn("codex", { win }); await settle(20);
  assert.equal(updates, 1, "the sign-in found Conversation"); assert.equal(a.capabilities.conversation, true);
  assert.equal(win.chans.size, 0, "and it stopped for good then"); c.abort();
});

test("announceSignIn reaches other tabs both ways, and Accounts announces once its after-sign-in ask answers", () => {
  const win = fakeWin(); let heard = null;
  const other = new win.BroadcastChannel(SIGNIN_CHANNEL); other.onmessage = (e) => { heard = e.data; };
  announceSignIn("claude", { win });
  assert.equal(heard?.provider, "claude"); assert.equal(JSON.parse(win.store.get(SIGNIN_KEY)).provider, "claude");
  const accounts = readFileSync(new URL("../web/places/accounts/index.mjs", import.meta.url), "utf8");
  const body = accounts.slice(accounts.indexOf("const startWaiting = "), accounts.indexOf("const startWaiting = ") + 700);
  assert.match(body, /\/api\/studio\/agents\/after-sign-in[\s\S]*if \(signal\.aborted \|\| !r \|\| r\.ok === false\) return;[\s\S]*announceSignIn\(p\);/, "only after a good answer");
});

test("qa: a Claude page missing Conversation also catches up after sign-in", async () => {
  const win = fakeWin(), a = { ...agent(), app: "claude-code" }, c = new AbortController(); let updates = 0;
  waitForConversation(a, { api: async () => ({ agents: [{ ...a, state: "running", capabilities: { conversation: true, terminal: true } }] }) }, c.signal,
    () => updates++, { win, pollMs: 1 });
  await settle(); c.abort();
  assert.equal(updates, 1); assert.equal(a.capabilities.conversation, true);
});

test("qa: an unread rig is unknown, so three missing rows cannot permanently remove the sign-in listener", async () => {
  const win = fakeWin(), a = agent(), c = new AbortController(); let reads = 0, recovered = false, updates = 0;
  waitForConversation(a, { api: async () => { reads++; return recovered
    ? { agents: [{ ...a, state: "running", capabilities: { terminal: true, conversation: true } }] }
    : { agents: [], unreadRigs: [{ rig: "qa", why: "Core temporarily unavailable" }] }; } }, c.signal,
    () => updates++, { win, pollMs: 1 });
  await settle(); assert.ok(reads >= 3); recovered = true; announceSignIn("codex", { win }); await settle(); c.abort();
  assert.equal(updates, 1);
});

// nowLine returned at once without Conversation, and ctx.live() stopped the soft redraw that used
// to start it again, so the header chip and the Terminal banner didn't follow Core after the tab appeared. followConversation starts it then.
import { followConversation } from "../web/places/agents/agent-page.mjs";
test("follow-ups: once Conversation arrives, a state change from Core moves the chip, in place (same page, no navigation)", async () => {
  const win = fakeWin(), a = { ...agent(), state: "running", about: { activity: "working" } }, c = new AbortController(), el = { id: "anow" };
  let conversation = false, activity = "working", tabs = 0, states = 0, went = 0; const painted = [], latest = [];
  const ctx = { live: () => {}, go: () => { went++; }, api: async (path) => {
    if (path.startsWith("/api/studio/agents/latest")) { latest.push(path); return { agents: [{ id: a.id, state: "running", activity }] }; }
    return { agents: [{ ...a, state: "running", capabilities: { terminal: true, conversation } }] };
  } };
  followConversation(el, a, ctx, c.signal, { onConversation: () => tabs++, onState: () => states++ },
    { win, pollMs: 1, everyMs: 5, paint: (target, t) => painted.push([target, t]) });
  await settle(); assert.equal(latest.length, 0, "no Now read before Conversation"); assert.equal(tabs, 0);
  conversation = true; await settle();
  assert.equal(tabs, 1, "the tab came"); assert.ok(latest.length >= 1, "and the Now line started");
  activity = "needs-input"; await settle(30);
  assert.ok(states >= 1, "Core's state moved the chip"); assert.equal(a.about.activity, "needs-input");
  assert.ok(painted.every(([t]) => t === el), "drawn into the same header"); assert.equal(went, 0, "no navigation, so the open Terminal stays");
  c.abort();
});
test("follow-ups: a page that has Conversation from the start reads Now at once, and only once per tick (no second Now line)", async () => {
  const win = fakeWin(), a = { ...agent(), capabilities: { terminal: true, conversation: true }, state: "running", about: {} }, c = new AbortController();
  let reads = 0, roster = 0;
  const ctx = { api: async (path) => { if (path.startsWith("/api/studio/agents/latest")) { reads++; return { agents: [{ id: a.id, state: "running" }] }; } roster++; return { agents: [] }; } };
  followConversation({}, a, ctx, c.signal, { onConversation: () => assert.fail("already there"), onState: () => {} }, { win, everyMs: 1000, paint: () => {} });
  await settle(); c.abort();
  assert.equal(reads, 1); assert.equal(roster, 0, "no roster polling for a page that has it");
});

// The follow-up loop on a real lane: a sign-out and a new Codex sign-in on the SAME open Accounts page never asked the host
// again (the page asked once per page and provider), so the waiting lead stayed at its sign-in until the page was reloaded.
import { askKeyOf } from "../web/places/agents/signin-banner.mjs";
test("follow-ups: Accounts asks once per provider AND sign-in attempt: a new sign-in on the same page asks again, rereads don't", () => {
  const asked = new Set(), asks = [];
  const read = (current) => { for (const p of ["claude", "codex"]) { const k = askKeyOf(p, current[p]); if (k && !asked.has(k)) { asked.add(k); asks.push(p); } } };
  read({ codex: { signedIn: false, since: null } });
  read({ codex: { signedIn: true, since: "2026-11-30T13:09:23.717Z" } }); read({ codex: { signedIn: true, since: "2026-11-30T13:09:23.717Z" } });
  read({ codex: { signedIn: false, since: null } });
  read({ codex: { signedIn: true, since: "2026-11-30T13:12:18.350Z" } }); read({ codex: { signedIn: true, since: "2026-11-30T13:12:18.350Z" } });
  read({ claude: { via: "token", signedIn: true, since: null } }); read({ claude: { via: "token", signedIn: true, since: null } });
  assert.deepEqual(asks, ["codex", "codex", "claude"], "one ask per attempt; a token sign-in once per page");
  const page = readFileSync(new URL("../web/places/accounts/index.mjs", import.meta.url), "utf8");
  assert.match(page, /const k = askKeyOf\(p, signin\?\.current\?\.\[p\]\); if \(k && !st\.asked\.has\(k\)\) \{ st\.asked\.add\(k\); startWaiting\(p\); \}/, "the page uses it");
});
