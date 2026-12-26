// A new buyer never met their lead: one explicit action, nothing sent for them. While no
// person has written to the lead, its Conversation says what the lead does and offers [Say hello], which sends the hello as the person; Home's
// Welcome (before the first post) offers "Talk to <lead> →" and example asks that open its Conversation with the words in the box.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { HELLO, helloShows, setConversationDraft, takeArrival, ARRIVE_WORDS } from "../web/places/agents/index.mjs";
import home, { WWORDS, TWORDS, madeApps, doneOf, todayTpl, todayTitle, askTargetOf } from "../web/places/home/index.mjs";
import * as homeModule from "../web/places/home/index.mjs";   // the whole module, so a test of an export fails on its own assertion where it's missing
import { needsCount } from "../web/places/home/find.mjs";
import { fakeEl, toHtml } from "./browser/tpl-string.mjs";

const WEB = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
const LEAD = "workshop-lead@hosted", a = { id: LEAD, name: "workshop-lead" };

test("the words", () => {
  assert.equal(HELLO.lede("workshop-lead", "Harbor box"), "workshop-lead leads your team on Harbor box. Tell it what you'd like built, fixed or figured out, and it gets the team working on it.");
  assert.equal(HELLO.button, "Say hello");
  assert.equal(HELLO.text("workshop-lead"), "Hi workshop-lead, I've just set this up. What can you and the team do for me here?");
});

test("the hello shows only on the lead's Conversation, to someone who can send, before any person has written", () => {
  const notices = [{ from: "other", sender: "OpenRig", text: "OpenRig: a skill, x, is now installed for you at /p. Read it" }, { from: "agent", text: "Startup check complete" }];
  assert.equal(helloShows({ a, lead: LEAD, canSend: true, messages: [] }), true);
  assert.equal(helloShows({ a, lead: LEAD, canSend: true, messages: notices }), true, "OpenRig's notices and the lead's own words aren't a person writing");
  assert.equal(helloShows({ a, lead: LEAD, canSend: true, messages: [...notices, { from: "me", text: "hi" }] }), false, "a person has written");
  assert.equal(helloShows({ a, lead: LEAD, canSend: true, messages: [], echoes: [{ text: "hi" }] }), false, "a message on its way");
  assert.equal(helloShows({ a, lead: LEAD, canSend: false, messages: [] }), false, "can't send here");
  assert.equal(helloShows({ a: { id: "helper@hosted" }, lead: LEAD, canSend: true, messages: [] }), false, "not the lead");
  assert.equal(helloShows({ a, lead: null, canSend: true, messages: [] }), false, "no lead known");
});

test("Say hello sends the hello as the person, by the Conversation's own send (and the first composer's form before one is recorded)", () => {
  assert.ok(WEB.includes('if (/** @type {HTMLElement} */ (e.target)?.closest?.("[data-say-hello]")) { send(HELLO.text(a.name), false); return; }'));
  assert.ok(WEB.includes('holder.querySelector("[data-say-hello]")?.addEventListener("click", () => { if (btn.disabled) return; box.value = HELLO.text(a.name); form.requestSubmit(); });'));
});

test("Home before the first post opens on Today: the machine's name, one ask box to the lead, the example asks, what the team made and finished, Needs you's line; with no lead, no way to ask", async () => {
  const LATEST = { ok: true, items: [
    { id: "qitem-a", title: "Beach weekend packing checklist", open: false, state: "done", updatedAt: "2026-12-11T10:00:00Z" },
    { id: "qitem-b", title: "Beach weekend packing checklist", open: false, state: "done", updatedAt: "2026-12-11T10:05:00Z" },
    { id: "qitem-c", title: "Still going", open: true, state: "in-progress", updatedAt: "2026-12-11T10:06:00Z" },
    { id: "qitem-d", title: "Withdrawn", open: false, state: "done", canceled: true, updatedAt: "2026-12-11T10:07:00Z" }] };
  const APPS = { apps: [{ id: "weekly-digest", name: "Weekly digest", folder: "projects" }, { id: "setup", name: "Set up", folder: "" }, { id: "old", name: "Old", archived: true }] };
  const draw = async (lead) => {
    const el = fakeEl({ innerHTML: "", addEventListener() {}, querySelector: () => null });
    const went = [];
    const ctx = { lead, workspace: "General team", api: async (u) => (String(u).startsWith("/api/places/home/press") ? { ok: true, empty: true, groups: [] } : String(u) === "/api/studio/agents" ? { agents: [{ id: LEAD, name: "workshop-lead" }], leadUp: true }
      : String(u) === "/api/studio/apps" ? APPS : String(u) === "/api/places/work/latest" ? LATEST : String(u) === "/api/places/needs/badge" ? { ok: true, count: 2 } : {}),
      href: (t) => (t.agent ? `/agents/${t.agent}?tab=${t.tab}` : t.app ? `/apps/${t.app}` : t.item ? `/work/item/${t.item}` : t.needs ? "/needs" : "/"), go: (to) => went.push(to), live() {}, store: { get: () => null, set() {} } };
    await home.main(el, {}, ctx, new AbortController().signal);
    return { h: el.innerHTML, el, ctx, went };
  };
  const { h, el, ctx, went } = await draw(LEAD);
  assert.match(h, /<h2>General team<\/h2>/, "the machine's name, not 'Welcome to your Studio'");
  assert.doesNotMatch(h, /Welcome to your Studio/);
  assert.match(h, new RegExp(TWORDS.line.replace(/\./g, "\\.")));
  assert.match(h, /<form class="press-ask" data-today-ask action="\/agents\/workshop-lead@hosted\?tab=conv" data-ask-to="workshop-lead@hosted">/);
  assert.match(h, /placeholder="Ask your team for something…"/);
  assert.match(h, /<button class="or-btn primary" type="submit">Ask your team<\/button>/);
  for (const x of WWORDS.asks) assert.ok(h.includes(`data-welcome-ask="${x.replace(/'/g, "&#39;")}"`) || h.includes(`data-welcome-ask="${x}"`), x);
  assert.match(h, /data-today-app="weekly-digest"><span>Weekly digest, made by your team<\/span> <a class="or-link" href="\/apps\/weekly-digest">Open<\/a>/, "what the team made, first");
  assert.doesNotMatch(h, /data-today-app="setup"|data-today-app="old"/, "never Set up, never an archived app");
  assert.equal((h.match(/Beach weekend packing checklist/g) ?? []).length, 1, "a request and its answer show once");
  assert.match(h, /data-today-item="qitem-a"/, "under the request's (older) id");
  assert.doesNotMatch(h, /Still going|Withdrawn/, "only what's finished, never a canceled one");
  assert.match(h, /<a class="or-link" href="\/needs">2 things need you →<\/a>/);
  assert.match(h, /Your team's posts land here by day/, "the Press's line, at the foot");
  // The ask box: the words go in the lead's Conversation box, and the Conversation opens; nothing is sent from Home.
  const stored = new Map(); ctx.store = { get: (k, d) => (stored.has(k) ? stored.get(k) : d), set: (k, v) => stored.set(k, v) };
  const form = { getAttribute: (k) => (k === "action" ? `/agents/${LEAD}?tab=conv` : k === "data-ask-to" ? LEAD : null), querySelector: () => ({ value: "  Plan a beach weekend  " }), closest: (q) => (q === "[data-today-ask]" ? form : null) };
  let prevented = false;
  el.onsubmit({ target: form, preventDefault: () => { prevented = true; } });
  assert.ok(prevented);
  assert.equal(stored.get("draft:" + JSON.stringify([LEAD, ""])), "Plan a beach weekend");
  assert.deepEqual(went, [`/agents/${LEAD}?tab=conv`]);
  // An example ask still puts its words in the box (the Welcome's behaviour).
  const ask = { getAttribute: (k) => (k === "data-welcome-ask" ? WWORDS.asks[1] : k === "data-ask-to" ? LEAD : null), closest: (q) => (q === "[data-welcome-ask]" ? ask : null) };
  stored.clear(); el.onclick({ target: ask });
  assert.equal(stored.get("draft:" + JSON.stringify([LEAD, ""])), WWORDS.asks[1]);
  const none = (await draw(null)).h;
  assert.match(none, /This machine has no team lead set up yet, so there's no one to ask\./);
  assert.doesNotMatch(none, /data-today-ask|data-welcome-ask/);
});

test("Today: a 'Not right?' correction reads as what happened to the line, in the person's words, never the row's raw summary", () => {
  assert.equal(todayTitle("Not right: Already done · Book the ferry"), "Book the ferry: filed as done, as you said");
  assert.equal(todayTitle("Not right: Not mine · Water the plants"), "Water the plants: taken off your list, as you said");
  assert.equal(todayTitle("Not right: Wrong project · Order seeds"), "Order seeds: moved to its project, as you said");
  assert.equal(todayTitle("Not right: Edit · Draft the menu"), "Draft the menu: reworded, as you said");
  assert.equal(todayTitle("First pass done: 2 of 2 sessions read; 2 projects filed"), "First pass done: 2 of 2 sessions read; 2 projects filed", "any other title as it is");
  assert.equal(todayTitle("Not right: Maybe · x"), "Not right: Maybe · x", "only the choices Studio files");
  const ctx = { href: (t) => (t.item ? `/work/item/${t.item}` : "/needs") };
  const h = toHtml(todayTpl({ name: "G", lead: LEAD, talk: "/t", needs: 0, foot: "", ctx, apps: [], done: [{ id: "q1", title: "Not right: Already done · Build the online order form" }] }));
  assert.match(h, /data-today-item="q1"><a class="or-link" href="\/work\/item\/q1">Build the online order form: filed as done, as you said<\/a>/);
  assert.doesNotMatch(h, /Not right:/);
});

test("Home before any team: it names the Advisor and Operator, never a 'team's lead' that doesn't exist yet; a real team's lead keeps its words", () => {
  const ctx = { href: (t) => (t.item ? `/work/item/${t.item}` : "/needs") };
  const h = (lead, o = {}) => toHtml(todayTpl({ name: "G", lead, talk: "/t", needs: 0, foot: "", ctx, apps: [], done: [], ...o }));
  const k = h("operator-agent@kernel");
  assert.match(k, /<p class="press-welcome-line">Your Advisor and Operator are ready\. Ask them for anything\.<\/p>/);
  assert.match(k, /placeholder="Ask them for something…"/);
  assert.match(k, /<button class="or-btn primary" type="submit">Ask<\/button>/);
  assert.match(k, /Nothing finished yet\. Ask them for something above/);
  assert.doesNotMatch(k, /team(?:&#39;|')s lead|Ask your team/, "no team's lead before a team");
  assert.match(h("operator-agent@kernel", { signin: "claude" }), /Your Advisor and Operator need Claude signed in first\./);
  const t = h("workshop-lead@hosted");
  assert.match(t, new RegExp(TWORDS.line.replace(/\./g, "\\.")), "a real team's lead: as before");
  assert.match(t, /type="submit">Ask your team<\/button>/);
});

test("Today: a failed read says so, never 'Nothing finished yet'", () => {
  const ctx = { href: (t) => (t.app ? `/apps/${t.app}` : t.item ? `/work/item/${t.item}` : "/needs") };
  const h = (/** @type {any} */ o) => toHtml(todayTpl({ name: "G", lead: LEAD, talk: "/t", needs: 0, foot: "", ctx, ...o }));
  const workFailed = h({ apps: [{ id: "a", name: "A" }], done: null });
  assert.match(workFailed, /data-today-app="a"/, "what was read is listed");
  assert.match(workFailed, /data-today-cant/); assert.doesNotMatch(workFailed, /Nothing finished yet/);
  const bothEmpty = h({ apps: [], done: [] });
  assert.match(bothEmpty, /Nothing finished yet/); assert.doesNotMatch(bothEmpty, /data-today-cant/);
  assert.doesNotMatch(h({ apps: null, done: [] }), /Nothing finished yet/, "the apps read failed: not 'nothing' either");
});

test("Today keeps Needs you's partial positive count, never claiming nothing is waiting", () => {
  const ctx = { href: () => "/needs" };
  const draw = (badge) => toHtml(todayTpl({ name: "G", lead: LEAD, talk: "/t", apps: [], done: [], needs: needsCount(badge), foot: "", ctx }));
  const partial = draw({ count: 1, partial: true });
  assert.match(partial, /href="\/needs">1\+ things need you →<\/a>/);
  assert.doesNotMatch(partial, /Nothing needs you right now/);
  assert.match(draw({ count: 1 }), /href="\/needs">1 thing needs you →<\/a>/);
  assert.match(draw({ count: 0 }), /Nothing needs you right now/);
  assert.doesNotMatch(draw({ count: 0, partial: true }), /Nothing needs you right now|things need you/,
    "an incomplete zero is unknown, not an empty queue");
});

test("Today's pieces: madeApps keeps the team's live apps; doneOf keeps finished work once per result, newest first", () => {
  assert.deepEqual(madeApps({ apps: [{ id: "a", folder: "projects" }, { id: "b", folder: "studio" }, { id: "sign-in" }, { id: "c", archived: true }] }).map((x) => x.id), ["a"]);
  assert.equal(doneOf({ ok: false }), null, "an unreadable read says so");
  const d = doneOf({ ok: true, items: [{ id: "1", title: "X", open: false, updatedAt: "2026-12-11T09:00:00Z" }, { id: "2", title: "x ", open: false, updatedAt: "2026-12-11T11:00:00Z" }, { id: "3", title: "Y", open: false, updatedAt: "2026-12-11T10:00:00Z" }] });
  assert.deepEqual(d.map((i) => i.id), ["1", "3"], "X once (under its first, the request), and newest first by its latest time");
});
test("an example ask opens the Conversation ready to send: the box takes focus once; the person's own words are kept and it says so; an unchanged earlier ask is replaced", () => {
  const stored = new Map(), ctx = { workspace: "W", store: { get: (k, d) => (stored.has(k) ? stored.get(k) : d), set: (k, v) => stored.set(k, v) } };
  assert.equal(setConversationDraft(ctx, LEAD, "Build a page"), true);
  assert.deepEqual(takeArrival(ctx, LEAD), { kept: false, send: false }, "the Conversation it opens: focus, nothing to say, nothing sent");
  assert.equal(takeArrival(ctx, LEAD), null, "once only: a later visit is an ordinary one");
  assert.equal(setConversationDraft(ctx, LEAD, "Fix the form"), true, "an earlier ask nobody changed is replaced");
  assert.equal(stored.get("draft:" + JSON.stringify([LEAD, ""])), "Fix the form");
  assert.deepEqual(takeArrival(ctx, LEAD), { kept: false, send: false });
  stored.set("draft:" + JSON.stringify([LEAD, ""]), "Fix the form on the login page");   // the person changed it
  assert.equal(setConversationDraft(ctx, LEAD, "Build a page"), false, "the person's own words are kept");
  assert.deepEqual(takeArrival(ctx, LEAD), { kept: true, send: false });
  assert.equal(ARRIVE_WORDS.kept, "Your message box already had words in it, so nothing was added.");
  assert.equal(takeArrival(ctx, "other@team"), null, "another agent's Conversation: nothing");
  setConversationDraft(ctx, LEAD, "x");
  for (const [k] of stored) if (String(k).includes("arrive:")) stored.set(k, { at: Date.now() - 120_000, kept: false });   // two minutes ago
  assert.equal(takeArrival(ctx, LEAD), null, "a click long ago doesn't steal focus later");
  // Both composers read it: the first one (before a conversation is recorded) and the full one (not a wall tile, not about an item).
  assert.ok(WEB.includes("const arrival = takeArrival(ctx, a.id);"));
  assert.ok(WEB.includes("let arrival = about || !v2 ? null : takeArrival(ctx, a.id);"));
  assert.ok(WEB.includes("if (arrival && readSettled && !form.text.disabled && !(arrival.send && state.pending)) {") && WEB.includes("arrival = null; focusEnd(form.text);"), "focus once the box can send, after its first read has answered");
  // Home's "Ask your team" (send: true) is sent on arrival by both composers, once, never over the person's own words.
  stored.set("draft:" + JSON.stringify([LEAD, ""]), "");
  assert.equal(setConversationDraft(ctx, LEAD, "Build a page", { send: true }), true);
  assert.deepEqual(takeArrival(ctx, LEAD), { kept: false, send: true, words: "Build a page" }, "the ask carries its own words: only those are sent");
  assert.equal(takeArrival(ctx, LEAD), null, "taken once");
  stored.set("draft:" + JSON.stringify([LEAD, ""]), "my own words");
  assert.equal(setConversationDraft(ctx, LEAD, "Build a page", { send: true }), false);
  assert.deepEqual(takeArrival(ctx, LEAD), { kept: true, send: false }, "the person's own words are never sent by an ask");
  // The full Conversation sends it through its own send, once nothing is still on its way (it waits, never drops it), and
  // only while the box still holds the asked words (another tab's or the person's edit waits for their Send).
  assert.ok(WEB.includes("if (arrival && readSettled && !form.text.disabled && !(arrival.send && state.pending)) {"), "an ask waits for a send in flight (and for the first read)");
  assert.ok(WEB.includes('const words = form.text.value.trim(), go = arrival.send === true && !arrival.kept && words === String(arrival.words ?? "").trim();'), "only the asked words");
  assert.ok(WEB.includes("if (go && words) { if (onlyRequest) form.requestSubmit?.(); else send(words, true); }"), "an arrived ask on a request-only box submits, so it goes as a request");
  assert.equal(WEB.match(/arrival = null; focusEnd\(form\.text\);/g).length, 1, "consumed in one place, after the wait");
  const HOME = fs.readFileSync(new URL("../web/places/home/index.mjs", import.meta.url), "utf8");
  assert.ok(HOME.includes("setConversationDraft(ctx, askTo, words, { send: true });"), "Today's Ask your team asks to send");
  assert.ok(!/data-welcome-ask[^\n]*send: true/.test(HOME), "a Welcome example only fills the box");
  assert.ok(WEB.includes("if (arrival?.send && !arrival.kept && box.value.trim() === String(arrival.words).trim()) queueMicrotask(() => { if (!signal.aborted && !btn.disabled) form.requestSubmit?.(); });"), "the first composer through its own submit");
});

test("Home while the lead's sign-in is still needed: one sentence and the one link, never 'ready' above a box that can't be answered", async () => {
  const el = fakeEl({ innerHTML: "", addEventListener() {}, querySelector: () => null });
  const ctx = { lead: LEAD, workspace: "General team", api: async (u) => (String(u).startsWith("/api/places/home/press") ? { ok: true, empty: true, groups: [] }
    : String(u) === "/api/signin" ? { current: { claude: { signedIn: false } } } : String(u) === "/api/studio/agents" ? { agents: [{ id: LEAD, app: "claude-code", state: "waiting", about: { thisMachine: true } }] } : String(u) === "/api/places/needs/badge" ? { count: 0 } : {}),
    href: (t) => (t.agent ? `/agents/${t.agent}?tab=${t.tab}` : t.needs ? "/needs" : "/"), go() {}, live() {}, store: { get: () => null, set() {} } };
  await home.main(el, {}, ctx, new AbortController().signal);
  const h = el.innerHTML;
  assert.match(h, /data-today-signin>Your team's lead needs Claude signed in first\.<\/p>/);
  assert.match(h, /<a class="or-btn primary" href="\/accounts\?start=claude" data-today-signin-go>Sign in to Claude<\/a>/);
  assert.doesNotMatch(h, /something above/, "no pointer to a box that isn't there");
  assert.doesNotMatch(h, /data-today-ask|lead is ready/, "no ask box and no 'ready' while it can't run");
  // A sign-in read that failed says nothing new: the usual line and box.
  const el2 = fakeEl({ innerHTML: "", addEventListener() {}, querySelector: () => null });
  await home.main(el2, {}, { ...ctx, api: async (u) => (String(u) === "/api/signin" ? { ok: false } : ctx.api(u)) }, new AbortController().signal);
  assert.match(el2.innerHTML, /data-today-ask/); assert.doesNotMatch(el2.innerHTML, /data-today-signin/);
});

test("Home's sign-in line names the lead's own coding agent: Core's leadApp when the roster lists none; no app at all when nobody can say", async () => {
  // A Codex lead before any sign-in: the roster couldn't be read, so the page's order (Claude first) said "needs Claude signed in first".
  const run = async (agents, current) => {
    const el = fakeEl({ innerHTML: "", addEventListener() {}, querySelector: () => null });
    const ctx = { lead: LEAD, workspace: "General team", api: async (u) => (String(u).startsWith("/api/places/home/press") ? { ok: true, empty: true, groups: [] }
      : String(u) === "/api/signin" ? { current } : String(u) === "/api/studio/agents" ? agents : String(u) === "/api/places/needs/badge" ? { count: 0 } : {}),
      href: (t) => (t.agent ? `/agents/${t.agent}?tab=${t.tab}` : t.needs ? "/needs" : "/"), go() {}, live() {}, store: { get: () => null, set() {} } };
    await home.main(el, {}, ctx, new AbortController().signal);
    return el.innerHTML;
  };
  const none = { claude: { signedIn: false }, codex: { signedIn: false } };
  const unread = { agents: [], workspace: "General team", canSend: true, why: "The Studio's team couldn't be read." };
  const codex = await run({ ...unread, leadApp: "codex" }, none);
  assert.match(codex, /data-today-signin>Your team's lead needs ChatGPT signed in first\.<\/p>/);
  assert.match(codex, /href="\/accounts\?start=codex" data-today-signin-go>Sign in to ChatGPT</);
  assert.doesNotMatch(codex, /Claude/);
  const unsure = await run(unread, none);
  assert.match(unsure, /data-today-signin>Your team's lead needs to be signed in first\.<\/p>/);
  assert.match(unsure, /<a class="or-btn primary" href="\/accounts" data-today-signin-go>Go to Sign-ins<\/a>/, "Sign-ins, starting nothing");
  assert.doesNotMatch(unsure, /Claude|ChatGPT|start=/);
  assert.match(await run(null, none), /needs to be signed in first/, "a roster read that failed outright: no app named either");
  // The lead unknown and one app signed in: the usual line and box (the lead may well run it), never a line that names nothing.
  assert.match(await run(unread, { claude: { signedIn: true }, codex: { signedIn: false } }), /data-today-ask/);
  // Signed in to the lead's app: the usual line and box, whatever the other app says.
  assert.match(await run({ ...unread, leadApp: "codex" }, { claude: { signedIn: false }, codex: { signedIn: true } }), /data-today-ask/);
});

test("Home's sign-in line is the lead's own: another team's agent waiting on its sign-in never blocks the Advisor and Operator", async () => {
  // The kernel runs on Claude, signed in and working; another team's reviewer runs on Codex, signed out. Home said "Your Advisor and
  // Operator need ChatGPT signed in first"; Needs you and Sign-ins name the reviewer.
  const OPERATOR = "operator-agent@kernel", ADVISOR = "advisor-lead@kernel";
  const up = { thisMachine: true, startedAt: "2026-12-01T10:00:00Z" };
  const kernel = [{ id: OPERATOR, rig: "kernel", app: "claude-code", state: "idle", about: { ...up, logicalId: "operator.agent" } },
    { id: ADVISOR, rig: "kernel", app: "claude-code", state: "idle", about: { ...up, logicalId: "advisor.lead" } }];
  const reviewer = { id: "reviewer@other-team", rig: "other-team", app: "codex", state: "waiting", about: { thisMachine: true, signinNeeded: "codex" } };
  const current = { claude: { signedIn: true }, codex: { signedIn: false } };
  const run = async (agents, cur = current) => {
    const el = fakeEl({ innerHTML: "", addEventListener() {}, querySelector: () => null });
    const ctx = { lead: OPERATOR, workspace: "General team", api: async (u) => (String(u).startsWith("/api/places/home/press") ? { ok: true, empty: true, groups: [] }
      : String(u) === "/api/signin" ? { current: cur } : String(u) === "/api/studio/agents" ? { agents, leadUp: true } : String(u) === "/api/places/needs/badge" ? { count: 1 } : {}),
      href: (t) => (t.agent ? `/agents/${t.agent}?tab=${t.tab}` : t.needs ? "/needs" : "/"), go() {}, live() {}, store: { get: () => null, set() {} } };
    await home.main(el, {}, ctx, new AbortController().signal);
    return el.innerHTML;
  };
  const other = await run([...kernel, reviewer]);
  assert.doesNotMatch(other, /data-today-signin|ChatGPT/, "nothing about a sign-in the lead doesn't need");
  assert.match(other, /data-today-ask/);
  assert.equal(homeModule.leadSigninOf({ current }, { agents: [...kernel, reviewer] }, OPERATOR), "");
  // The kernel's own app signed out: Home still names it.
  const cur = { claude: { signedIn: false }, codex: { signedIn: false } };
  const out = kernel.map((a) => ({ ...a, state: "waiting", about: { thisMachine: true, logicalId: a.about.logicalId, signinNeeded: "claude" } }));
  assert.match(await run([...out, reviewer], cur), /data-today-signin>Your Advisor and Operator need Claude signed in first\.<\/p>/);
  // The kernel's Claude sign-in stopped working (Sign-ins' heldBy): named too, though Claude reads signed in.
  const lost = kernel.map((a) => ({ ...a, about: { ...a.about, signinNeeded: "claude", signinLost: true } }));
  assert.equal(homeModule.leadSigninOf({ current }, { agents: [...lost, reviewer] }, OPERATOR), "claude");
  // Core named the lead's app while the roster lists no agent: as before.
  assert.equal(homeModule.leadSigninOf({ current: cur }, { agents: [], leadApp: "codex" }, OPERATOR), "codex");
});

test("Home's Ask goes to the kernel's Advisor when the agents answer lists it; the lead stays the lead; no Advisor: the lead", async () => {
  const OPERATOR = "operator-agent@kernel", ADVISOR = "advisor-lead@kernel";
  const roster = { agents: [{ id: OPERATOR, rig: "kernel", about: { logicalId: "operator.agent" } }, { id: ADVISOR, rig: "kernel", about: { logicalId: "advisor.lead" } }] };
  assert.equal(askTargetOf(roster, OPERATOR), ADVISOR);
  assert.equal(askTargetOf({ agents: [roster.agents[0]] }, OPERATOR), OPERATOR, "no Advisor listed: the lead");
  assert.equal(askTargetOf({ agents: [{ id: "advisor-lead@team", rig: "team", about: { logicalId: "advisor.lead" } }] }, OPERATOR), OPERATOR, "only the kernel's Advisor");
  assert.equal(askTargetOf(null, OPERATOR), OPERATOR, "a failed read: the lead");
  // An Advisor that's listed but offline would leave the first ask with nobody: the lead, while it's down.
  for (const state of ["stopped", "exited", "detached", "offline"]) {
    assert.equal(askTargetOf({ agents: [roster.agents[0], { ...roster.agents[1], state }] }, OPERATOR), OPERATOR, `an Advisor ${state}: the lead`);
  }
  assert.equal(askTargetOf({ agents: [roster.agents[0], { ...roster.agents[1], state: "running" }] }, OPERATOR), ADVISOR, "a running Advisor");
  const draw = async (agents) => {
    const el = fakeEl({ innerHTML: "", addEventListener() {}, querySelector: () => null });
    const stored = new Map(), went = [];
    const ctx = { lead: OPERATOR, workspace: "Bench", api: async (u) => (String(u).startsWith("/api/places/home/press") ? { ok: true, empty: true, groups: [] } : String(u) === "/api/studio/agents" ? agents
      : String(u) === "/api/places/needs/badge" ? { count: 0 } : {}),
      href: (t) => (t.agent ? `/agents/${t.agent}?tab=${t.tab}` : t.needs ? "/needs" : "/"), go: (to) => went.push(to), live() {}, store: { get: (k, d) => (stored.has(k) ? stored.get(k) : d), set: (k, v) => stored.set(k, v) } };
    await home.main(el, {}, ctx, new AbortController().signal);
    const to = /data-today-ask action="([^"]*)" data-ask-to="([^"]*)"/.exec(el.innerHTML);
    const form = { getAttribute: (k) => (k === "action" ? to?.[1] : k === "data-ask-to" ? to?.[2] : null), querySelector: () => ({ value: "Catch me up" }), closest: (q) => (q === "[data-today-ask]" ? form : null) };
    el.onsubmit({ target: form, preventDefault() {} });
    return { h: el.innerHTML, to, stored, went, ctx };
  };
  const a = await draw(roster);
  assert.deepEqual(a.to?.slice(1), [`/agents/${ADVISOR}?tab=conv`, ADVISOR], "the box and its Conversation are the Advisor's");
  assert.equal(a.stored.get("draft:" + JSON.stringify([ADVISOR, ""])), "Catch me up");
  assert.deepEqual(a.went, [`/agents/${ADVISOR}?tab=conv`]);
  assert.equal(a.ctx.lead, OPERATOR, "the lead itself is unchanged");
  assert.match(a.h, new RegExp(`data-welcome-ask="[^"]+" data-ask-to="${ADVISOR}"`), "the examples go to the Advisor too");
  const b = await draw({ agents: [roster.agents[0]] });
  assert.deepEqual(b.to?.slice(1), [`/agents/${OPERATOR}?tab=conv`, OPERATOR], "no Advisor: the lead, as before");
  assert.equal(b.stored.get("draft:" + JSON.stringify([OPERATOR, ""])), "Catch me up");
});
