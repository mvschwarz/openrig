// A seat on another machine shows what it has waiting on the person, from Needs you's
// own list (each item opens there, where its actions already reach that machine), and never a Talk or Terminal it can't offer.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { seatItems, SWORDS, askOutcome, workView, actionWords, talkWords, WWORDS, TWORDS, resolvable, rowLine, fromWords, clockWord, ownWords, TALK_TAIL, pairedConversationApi } from "../web/places/agents/machine-seat.mjs";
import * as seatModule from "../web/places/agents/machine-seat.mjs";
import { ANSWER_HERE, sentText } from "../server/places/machinetalk.mjs";
import { FWORDS } from "../web/places/work/fleet.mjs";
import { api } from "../web/shell/api.mjs";

test("a paired seat's items: only those from that seat on that machine", () => {
  const items = [
    { id: "q1", machine: "box2", from: { kind: "agent", address: "lead@team" }, title: "Pick a database" },
    { id: "q2", machine: "box2", from: { kind: "agent", address: "qa@team" }, title: "Another seat" },
    { id: "q3", machine: "box3", from: { kind: "agent", address: "lead@team" }, title: "Same seat name, another machine" },
    { id: "q4", from: { kind: "agent", address: "lead@team" }, title: "This machine's own" },
    { id: "q5", machine: "box2", from: { kind: "person" }, asker: { kind: "agent", address: "lead@team" }, title: "Asked by it" },
    null,
  ];
  assert.deepEqual(seatItems(items, "box2", "lead@team").map((i) => i.id), ["q1", "q5"]);
  assert.deepEqual(seatItems(null, "box2", "lead@team"), []);
  assert.equal(SWORDS.none("lead"), "Nothing from lead needs you.");
  assert.equal(SWORDS.sent("lead", "Build box"), "Delivered to Build box. lead hasn't started on it yet.");
  assert.equal(SWORDS.unknown("lead"), "We couldn't confirm it was sent. Check lead's work before asking again.");
});

// Its Terminal tab, where home's Core relays it and only then, is pinned in paired-terminal.test.mjs.
// Paired machines: Conversation is the local Conversation with its reads and send through home's Core, and Work is its real queue; its items still open in
// Needs you, and Ask stays under Work. The page's writes are exactly three, each to Studio's own place server, which checks the machine and seat.
test("the page: Conversation is the same conversation() as a local agent's, Work its real queue with Needs you and Ask; every write goes to Studio's own place servers", () => {
  const page = fs.readFileSync(new URL("../web/places/agents/machines.mjs", import.meta.url), "utf8");
  const fn = page.slice(page.indexOf("export async function machineAgent("), page.indexOf("\n}\n", page.indexOf("export async function machineAgent(")));
  // One Conversation: the local conversation(), its reads and send through home's Core; the gap line and the command where
  // that machine's OpenRig can't serve it.
  assert.match(fn, /if \(tab === "conv"\) \{[\s\S]*?if \(!probe \|\| probe\.ok === false \|\| probe\.supported !== true \|\| typeof ui\?\.conversation !== "function"\) \{ gap\(\); return; \}[\s\S]*?return ui\.conversation\(slot, \{ \.\.\.a, id: route\.agent, seat \}, route, ctx, signal, \{ api: pairedConversationApi\(ctx, who, \{ onSession \}\), request \}\);/,
    "the same Conversation as a local agent's, else the gap line and the command");
  assert.doesNotMatch(fn, /drawSeatTalk|drawPairedCurrent/, "no separate log card or Talk form");
  assert.match(fn, /if \(tab === "work"\) return drawSeatWork\(el\.querySelector\("\[data-seat-work-slot\]"\), who, ctx, signal\);/);
  const seat = fs.readFileSync(new URL("../web/places/agents/machine-seat.mjs", import.meta.url), "utf8");
  assert.match(seat, /ctx\.href\(\{ needs: \{ open: keyOf\(i\) \} \}\)/, "each item opens in Needs you, where its actions are");
  assert.match(seat, /drawSeatItems\(el\.querySelector\("\[data-seat-items-slot\]"\), who, ctx, signal\);/, "Needs you under Work; asking is the Conversation's queue request");
  assert.deepEqual([...seat.matchAll(/method: "POST"/g)].length, 3, "an action, a Talk send, a picture saved with a message (the Ask is the chat box's request, machines.mjs)");
  assert.match(fn, /ctx\.api\(`\/api\/places\/machineask\/\$\{encodeURIComponent\(machine\)\}`, \{ method: "POST", body: \{ seat, text \} \}\)/);
  assert.doesNotMatch(seat, /function drawAsk\(/, "no dead Ask form");
  assert.match(seat, /const base = \(machine, seat\) => `\/api\/places\/machinequeue\//);
  assert.match(seat, /const talk = `\/api\/places\/machinetalk\//);
});

test("Ask's words follow what the browser knows: Delivered only on outcome 'sent'; a dropped hop or an unreadable 200 is unknown", async () => {
  const real = globalThis.fetch;
  const through = async (fake) => { globalThis.fetch = fake; try { return askOutcome(await api("/api/places/machineask/m1", { method: "POST", body: { seat: "a@r", text: "hi" } }, { retries: [] })); } finally { globalThis.fetch = real; } };
  const json = (body, status = 200) => async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  assert.equal(await through(json({ ok: true, outcome: "sent", id: "q1" })), "sent");
  assert.equal(await through(async () => { throw new TypeError("network"); }), "unknown", "the connection dropped: Core may have the row");
  assert.equal(await through(async () => new Response("<html>", { status: 200 })), "unknown", "a 200 the browser couldn't read is not Delivered");
  assert.equal(await through(json({ ok: true })), "unknown", "a 200 without an outcome is not Delivered");
  assert.equal(await through(json({ ok: false, outcome: "unknown", why: "w" })), "unknown");
  assert.equal(await through(json({ ok: false, outcome: "refused", why: "Too long." }, 400)), "refused");
  assert.equal(await through(json({ ok: false, why: "x" }, 404)), "failed", "a plain refusal from the host is Not sent");
});

// Paired machines: each state says only what Studio knows, plus the one useful next step; never "failed" for what may
// have arrived; a stale list keeps its time; the older case is the HOME machine's Core, said with what still works.
test("Work's states: fresh, empty, stale with its time, unreadable, older (this machine's OpenRig), and a failed read never an empty queue", () => {
  const who = { agent: "lead", machine: "Build box", now: Date.parse("2026-12-04T17:30:00") };
  assert.deepEqual(workView({ ok: true, state: "fresh", items: [{ id: "qitem-1" }] }, who), { line: "", items: [{ id: "qitem-1" }] });
  assert.equal(workView({ ok: true, state: "fresh", items: [] }, who).line, "lead has nothing in its work.");
  const stale = workView({ ok: true, state: "stale", readAt: Date.parse("2026-12-04T17:21:00"), items: [{ id: "qitem-1" }] }, who);
  const t = new Date(Date.parse("2026-12-04T17:21:00")).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });   // Studio's one time format, the viewer's clock
  assert.deepEqual([stale.line, stale.items.length, stale.stale], [`Couldn't read lead's work on Build box just now. Showing what it had at ${t}.`, 1, true]);
  assert.equal(workView({ ok: true, state: "unreadable", items: [] }, who).line, "Couldn't read lead's work on Build box just now.");
  assert.equal(workView(null, who).line, "Couldn't read lead's work on Build box just now.", "a failed read is never 'nothing in its work'");
  assert.equal(workView({ ok: true, state: "older", items: [] }, who).line, "Reading lead's work needs a newer OpenRig on this machine. What lead asks you still shows in Needs you.");
  assert.equal(WWORDS.heading("lead", "Build box"), "lead's work on Build box");
});

test("Work's folded count: Core's own records are said as one line, kept while stale; nothing else is a count", () => {
  const who = { agent: "lead", machine: "Build box", now: Date.parse("2026-12-04T17:30:00") };
  assert.equal(workView({ ok: true, state: "fresh", items: [{ id: "qitem-1" }], bookkeeping: 2 }, who).bookkeeping, 2);
  assert.equal(workView({ ok: true, state: "fresh", items: [], bookkeeping: 1 }, who).line, "lead has nothing in its work.", "only bookkeeping: still nothing in its work");
  assert.equal(workView({ ok: true, state: "stale", readAt: 1, items: [], bookkeeping: 3 }, who).bookkeeping, 3);
  for (const b of [0, -1, "2", 1.5, null]) assert.equal("bookkeeping" in workView({ ok: true, state: "fresh", items: [], bookkeeping: b }, who), false, String(b));
  assert.equal(workView({ ok: true, state: "unreadable", items: [], bookkeeping: 2 }, who).bookkeeping, undefined);
  assert.deepEqual([FWORDS.bookkeeping(1), FWORDS.bookkeeping(2)], ["Also 1 behind-the-scenes update, not shown.", "Also 2 behind-the-scenes updates, not shown."]);
});

test("an action's words: done with its new state; unknown keeps the text and re-reads; changed re-reads; unreachable did nothing", () => {
  const m = { machine: "Build box" };
  assert.deepEqual(actionWords({ ok: true, outcome: "done", item: { state: "blocked" } }, m), { words: "Done. It's blocked now.", keepText: false, reread: false });
  assert.deepEqual(actionWords({ ok: true, outcome: "done" }, m), { words: "Done. Its new state couldn't be read yet.", keepText: false, reread: true });
  for (const r of [null, { status: 0 }, { ok: false, outcome: "unknown" }, { ok: true }]) {
    assert.deepEqual(actionWords(r, m), { words: "We couldn't confirm that reached Build box. Check this request's state before trying again.", keepText: true, reread: true, sameOp: true }, JSON.stringify(r));
  }
  assert.deepEqual(actionWords({ ok: false, outcome: "refused", why: "changed" }, m), { words: WWORDS.changed, keepText: true, reread: true });
  assert.equal(actionWords({ ok: false, outcome: "refused", why: "machine-unreachable" }, m).words, "Build box couldn't be reached just now, so nothing was done.");
  assert.equal(actionWords({ ok: false, outcome: "refused", why: "refused", said: "not allowed" }, m).words, "Not done: not allowed");
});

test("Talk's words: delivered (then the reply is read); unknown keeps the words and the button off; each refusal its own, none 'failed' for a maybe", () => {
  const w = { agent: "lead", machine: "Build box" };
  assert.deepEqual(talkWords({ ok: true, outcome: "delivered", sentLine: "Sent: x" }, w), { words: "Delivered to Build box. lead hasn't started on it yet.", keepText: false, poll: true });
  for (const r of [null, { status: 0 }, { ok: false, outcome: "unknown", sentLine: "Sent: x" }, { ok: true }]) {
    const t = talkWords(r, w);
    assert.deepEqual([t.words, t.keepText, t.holdButton], ["We couldn't confirm it was sent. Check lead's work before asking again.", true, true], JSON.stringify(r));
  }
  assert.equal(talkWords({ ok: false, outcome: "unknown", sentLine: "Sent: x" }, w).poll, true, "a maybe still reads the reply, which may show it arrived");
  assert.deepEqual(talkWords({ ok: false, outcome: "queued" }, w), { words: "lead is waiting for an answer on Build box, so nothing was typed. Your message is kept in its queue instead, so sending it again would add it twice.", keepText: false, poll: false });
  assert.equal(talkWords({ ok: false, outcome: "auth" }, w).words, "Talk can't reach lead from this Studio. Open Build box's own Studio to talk to it.");
  assert.equal(talkWords({ ok: false, outcome: "ssh" }, w).words, TWORDS.noReach("lead", "Build box"));
  assert.equal(talkWords({ ok: false, outcome: "older" }, w).words, "Talk needs a newer OpenRig on this machine. Open Build box's own Studio to talk to lead.", "never ask the seat Talk can't reach");
  assert.equal(talkWords({ ok: false, outcome: "unavailable" }, w).words, "Build box couldn't be reached just now. Nothing was sent.");
  assert.equal(talkWords({ ok: false, outcome: "refused" }, w).words, SWORDS.failed);
  // Held by the agent's typing guard there: never "Delivered", never "failed". Waiting for its own input: it goes by itself, the box clears.
  assert.deepEqual(talkWords({ ok: false, outcome: "held", waits: true, code: "draft_input_busy" }, w), { words: "lead's terminal input on Build box is busy, so this is waiting. It goes once the input is clear and activity settles.", keepText: false, poll: false });
  // Not known to be a half-typed message: OpenRig couldn't read its input (or Core named no reason), or it waits behind an earlier one.
  for (const code of ["draft_input_unknown", undefined]) assert.equal(talkWords({ ok: false, outcome: "held", waits: true, code }, w).words, "OpenRig couldn't confirm lead's input on Build box is free, so this is waiting. It goes once it is.", String(code));
  assert.equal(talkWords({ ok: false, outcome: "held", waits: true, code: "draft_held_behind_earlier" }, w).words, "An earlier message to lead on Build box is still waiting, so this one waits too. It goes after that one.");
  const kept = talkWords({ ok: false, outcome: "held", waits: false }, w);
  assert.deepEqual([kept.keepText, kept.poll], [true, false]); assert.match(kept.words, /won't type it by itself/);
});

test("Resolve only where Core settles it; a closed row takes no action; each refusal says what's true", () => {
  // Core's resolve takes a row parked on a person or a typed gate. A row blocked on another agent's row, or a Hold's reason, it refuses.
  assert.equal(resolvable({ state: "blocked", blockedOn: "owner@external" }), true);
  assert.equal(resolvable({ state: "blocked", blockedOn: "owner@external@host-0000a1a1" }), true);
  for (const g of ["external:vendor", "fold:abc", "auth:gh"]) assert.equal(resolvable({ state: "blocked", blockedOn: g }), true, g);
  for (const b of ["qitem-20261204173927-0123456789abcdef", "Holding until the README review.", "lead@team", null])
    assert.equal(resolvable({ state: "blocked", blockedOn: b }), false, String(b));
  assert.equal(resolvable({ state: "pending", blockedOn: "owner@external" }), false);
  const src = fs.readFileSync(new URL("../web/places/agents/machine-seat.mjs", import.meta.url), "utf8");
  assert.match(src, /CLOSED\.has\(it\.state\) \? \[\]/, "a closed row offers no Hold, Drop or note");
  assert.match(src, /data-work-state/, "the row's line takes the state its detail read");
  const m = { machine: "Lane P", agent: "main-lead" };
  assert.equal(actionWords({ ok: true, outcome: "done", item: { state: "done", closure: "canceled" } }, m).words, "Dropped. main-lead won't work on it.");
  assert.equal(WWORDS.notParked, "This one isn't waiting on you, so nothing changed.");
  assert.equal(WWORDS.closed, "This request is already closed. Here's where it stands.");
  assert.equal(actionWords({ ok: true, outcome: "done", item: { state: "blocked", closure: null } }, m).words, "Done. It's blocked now.");
  assert.deepEqual(actionWords({ ok: false, outcome: "refused", why: "not-parked" }, m), { words: WWORDS.notParked, keepText: true, reread: false });
  assert.deepEqual(actionWords({ ok: false, outcome: "refused", why: "closed" }, m), { words: WWORDS.closed, keepText: false, reread: true });
  assert.notEqual(actionWords({ ok: false, outcome: "refused", why: "not-parked" }, m).words, WWORDS.changed, "never 'changed' when it didn't");
  // Talk to a seat at a prompt: nothing was sent, and why; not "try again" (it can't work until the prompt is answered).
  const busy = talkWords({ ok: false, outcome: "busy" }, { agent: "main-lead", machine: "Lane P" });
  assert.deepEqual([busy.words, busy.keepText, busy.poll], ["main-lead is waiting for an answer on Lane P, so nothing was sent. Answer it there first, then send again.", true, false]);
});

// Work rows.
test("Work rows: 'Done · 10:11', capitalised with no leading dot; from the seat's name, never a raw address", () => {
  const now = Date.parse("2026-12-04T12:00:00");
  const ten = Date.parse("2026-12-04T10:11:00");
  assert.equal(rowLine({ state: "done", updatedAt: ten }, now), `Done · ${new Date(ten).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`);
  assert.equal(rowLine({ state: "in-progress" }, now), "In progress");
  const dec3 = Date.parse("2026-12-03T09:51:00");
  assert.equal(rowLine({ state: "blocked", updatedAt: dec3 }, now), "Blocked · 3 Dec", "another day: day first, never 'Dec 3'");
  assert.equal(clockWord(dec3, now), "3 Dec");
  assert.equal(fromWords("advisor-lead@lab-a", "paired"), "From advisor-lead");
  assert.equal(fromWords("advisor-lead@lab-a@paired", "paired"), "From advisor-lead", "that machine's own seat");
  assert.equal(fromWords("advisor-lead@lab-a@host-0000a1a1", "paired"), "From advisor-lead on another machine");
  assert.equal(fromWords("maya@external@host-0000a1a1", "paired"), "From maya", "a person is the same person on every machine");
  assert.equal(fromWords(null, "paired"), "");
  const src = fs.readFileSync(new URL("../web/places/agents/machine-seat.mjs", import.meta.url), "utf8");
  assert.match(src, /data-work-state>\$\{rowLine\(i\)\}/);
  assert.match(src, /if \(line\) line\.textContent = rowLine\(it\);/, "the row's line after its detail read, in the same words");
});

test("the paired agent's header: 'Claude Code · main · Lane P', the Agents pages' state words (never Running), redrawn when its state moves", () => {
  const page = fs.readFileSync(new URL("../web/places/agents/machines.mjs", import.meta.url), "utf8");
  const fn = page.slice(page.indexOf("export async function machineAgent("), page.indexOf("\n}\n", page.indexOf("export async function machineAgent(")));
  assert.match(fn, /const sub = \[ui\.APP\[a\.app\] \?\? a\.app, a\.pod, name\]\.filter\(Boolean\)\.join\(" · "\);/);
  assert.doesNotMatch(fn, /kindLine|stateWord|MWORDS\.unnamed/, "no 'Terminal agent', 'Running' or 'Unnamed machine'");
  assert.match(fn, /const name = pairedName\(r\?\.machine \?\? \{ id: machine \}, list \?\? undefined\);/, "the tree's own name for it");
  assert.match(fn, /rowOf\(a, \{ machine: name, machineId: machine, seen: typeof r\.readAt === "string" \? r\.readAt : undefined, asks \}\)/, "a last-seen read is Last seen");
  assert.match(fn, /stateOf\(\{ kind: row\.kind, last: row\.last, askAt: row\.ask, seen: !!row\.seen, seenAt: row\.seen, sleep: row\.sleep \}\)/);
  assert.match(fn, /el\.addEventListener\("agent-state", \(\) => \{ chip\(\); drawLimit\(\); \}, \{ signal \}\);/, "the Terminal saying Core's session is gone");
  assert.match(fn, /asks = new Map\(\[\.\.\.asksFrom\(d\)\]/, "an open ask from it is Needs you");
  assert.match(fn, /const who = \{ machine, seat, agent: a\.name, machineName: name, app: a\.app \};/);
});

test("Talk: a gone seat says so", () => {
  const g = talkWords({ ok: false, outcome: "gone" }, { agent: "main-lead", machine: "Lane P" });
  assert.deepEqual([g.words, g.keepText, g.poll], ["main-lead isn't running on Lane P right now, so nothing was sent.", true, false]);
});

test("an unknown or changed action keeps the person's words through the re-read; an unknown keeps its operation id", () => {
  const src = fs.readFileSync(new URL("../web/places/agents/machine-seat.mjs", import.meta.url), "utf8");
  assert.match(src, /return drawDetail\(box, id, who, ctx, signal, stale, w\.words, w\.keepText \? \{ verb, text, op: w\.sameOp \? op : opId\(\) \} : null\);/);
  assert.match(src, /if \(keep && verbs\.includes\(keep\.verb\)\) \{ choose\(keep\.verb, keep\.op\); area\.value = keep\.text; \}/, "back in the box, nothing sent");
  assert.equal(actionWords({ ok: false, outcome: "refused", why: "changed" }, { machine: "Lane P" }).sameOp, undefined, "a changed row is a new action");
});

test("Work's items, when they can't be read, show the server's own words (e.g. 'Choose who you're viewing as…'), else the generic line", () => {
  const seat = fs.readFileSync(new URL("../web/places/agents/machine-seat.mjs", import.meta.url), "utf8");
  assert.match(seat, /!ok \? html`<p class="muted" role="status">\$\{typeof r\?\.why === "string" && r\.why \? r\.why : SWORDS\.cant\(agent\)\}<\/p>`/);
});

// The viewer's own Ask showed 'From 5e5e5e5e…' (their raw entity id). It's theirs: "From you". Anyone else's stays as it was.
test("the viewer's own Ask reads 'From you'; another person's or an agent's is unchanged", () => {
  assert.equal(fromWords("5e5e5e5e@external@host-home", "box", "5e5e5e5e"), "From you");
  assert.equal(fromWords("theo@external@host-home", "box", "5e5e5e5e"), "From theo");
  assert.equal(fromWords("advisor-lead@lab-a", "paired", "advisor-lead"), "From advisor-lead", "an agent's seat is never 'you'");
  assert.equal(fromWords("5e5e5e5e@external@host-home", "box"), "From 5e5e5e5e", "no viewer known: as before");
});

// The Ask form left Work: asking is the Conversation's "Send as a queue request". Its follow, its words and the typing read
// that only its hint used went with it, so the Work tab asks the machine nothing for them.
test("Work's Ask and its follow are gone: no follow loop, no Ask words, no typing read for them", () => {
  const src = fs.readFileSync(new URL("../web/places/agents/machine-seat.mjs", import.meta.url), "utf8");
  for (const gone of ["followAsk", "askStep", "askLine", "ASK_FOLLOW", "onSent", "askHintWork"]) assert.ok(!src.includes(gone), gone);
  const work = src.slice(src.indexOf("export async function drawSeatWork("), src.indexOf("const ITEM_ID"));
  assert.doesNotMatch(work, /only=typing/, "the Work tab makes no typing read");
  for (const k of ["ask", "has", "answered", "ended"]) assert.equal(k in SWORDS, false, k);
});

// An agent this Studio doesn't type into (its machine's list): Talk isn't offered, Ask is; the agreed words, never "protected".
test("typing off: Talk's refusal and the page's line say what's possible and where to type; unknown says typing is off until the machine answers", () => {
  const w = { agent: "helper", machine: "Station B" };
  assert.deepEqual(talkWords({ ok: false, outcome: "typing-off", why: "protected_target" }, w),
    { words: "You can watch helper and send it work here. Typing into it is off in this Studio. To type into it, use a terminal on Station B.", keepText: true, poll: false });
  assert.deepEqual(talkWords({ ok: false, outcome: "unchecked" }, w),
    { words: "Typing is off until Station B answers. Studio can't check this agent's settings right now.", keepText: true, poll: false });
  const shown = [...Object.values(TWORDS), ...Object.values(SWORDS)].map((v) => (typeof v === "function" ? v("helper", "Station B") : String(v))).join("\n");
  assert.doesNotMatch(shown, /protect/i, "our word, never the page's");
});

test("the page reads the server's typing word: the Conversation sends only when it's on; Work points to the chat box's request", () => {
  const src = fs.readFileSync(new URL("../web/places/agents/machine-seat.mjs", import.meta.url), "utf8");
  assert.match(src, /ctx\.api\(`\$\{talk\}\?only=typing`, o\)/, "the Conversation reads it with its first read");
  assert.match(src, /if \(t && \(t\.typing === "on" \|\| t\.typing === "off"\)\) canSend = t\.typing === "on";/);
  // Work's own Ask box is gone; it points to the chat box's "Send as a queue request" (the same machineask send, machines.mjs).
  assert.match(src, /data-seat-ask-pointer/); assert.doesNotMatch(src, /<form class="card" data-seat-ask/);
});

// A link to one row on a paired seat (Needs you's answered card, Work across machines: ?tab=work&item=<qitemId>) opens that row once on
// arrival: in the list when it's there, else read on its own; a row the seat doesn't have now says so.
test("&item opens the named row: only a row id is taken; the list's own row opens in place, else its own read, else 'not here'", async () => {
  const { pickedItem } = await import("../web/places/agents/machine-seat.mjs");
  assert.equal(pickedItem("?tab=work&item=qitem-20261209005900-bbbbbbbb"), "qitem-20261209005900-bbbbbbbb");
  assert.equal(pickedItem("?tab=work&item=qitem-human-answer-0123456789abcdef0123"), "qitem-human-answer-0123456789abcdef0123");
  for (const bad of ["?tab=work", "?item=", "?item=../x", "?item=%3Cscript%3E", "?item=not-a-row"]) assert.equal(pickedItem(bad), null, bad);
  assert.equal(WWORDS.notHere("builder", "Maya's laptop"), "That item isn't in builder's work on Maya's laptop now. It may have been handed on or closed.");
  const seat = fs.readFileSync(new URL("../web/places/agents/machine-seat.mjs", import.meta.url), "utf8");
  const work = seat.slice(seat.indexOf("export async function drawSeatWork("), seat.indexOf("\n}\n", seat.indexOf("export async function drawSeatWork(")));
  assert.match(work, /await drawWorkList\(list, who, ctx, signal\);\n  if \(signal\.aborted\) return;\n[^\n]*\n  const picked = pickedItem\(\);\n  if \(picked\) await openPicked\(el, list, picked, who, ctx, signal\);/, "after the list, once");
  const open = seat.slice(seat.indexOf("export async function openPicked("), seat.indexOf("\n}\n", seat.indexOf("export async function openPicked(")));
  assert.match(open, /if \(btn\) \{\n    if \(btn\.getAttribute\("aria-expanded"\) !== "true"\) await toggleDetail\(/, "the listed row opens in place");
  assert.match(open, /r\?\.ok === false && r\.outcome === "refused" && r\.why === "item"\) \{\n    render\(html`<p class="muted" role="status" data-work-not-here>\$\{WWORDS\.notHere\(/, "a row the seat doesn't have says so");
  assert.match(open, /await drawDetail\(/, "else its own detail, with its actions");
});

// One Conversation for every agent: another machine's agent gets index.mjs conversation() with these reads and send. The
// separate read-only card, Talk form and Earlier card are gone, so nothing draws a second conversation for it.
test("the paired card, Talk form and Earlier card are gone from machine-seat", () => {
  for (const name of ["drawSeatTalk", "drawPairedCurrent", "drawPairedEarlier", "CURRENT_MS", "SENT_REREAD_MS"]) assert.equal(name in seatModule, false, name);
});

test("ownWords takes off what machinetalk wraps around a send from Studio; anything else is unchanged", () => {
  assert.equal(TALK_TAIL, "\n\n" + ANSWER_HERE, "the same ending the server adds");
  assert.equal(ownWords(sentText("What's next?")), "What's next?");
  assert.equal(ownWords(sentText("What's next?", "Maya")), "What's next?", "someone else's send: its From line too");
  assert.equal(ownWords("From Maya, through Studio:\nWhat's next?" + TALK_TAIL), "What's next?");
  assert.equal(ownWords("What's next?\nTwo lines."), "What's next?\nTwo lines.", "plain text is unchanged");
  assert.equal(ownWords("Quote: From Maya, through Studio:\nhi"), "Quote: From Maya, through Studio:\nhi", "only a From line at the start");
  assert.equal(ownWords("ends early" + TALK_TAIL + " more"), "ends early" + TALK_TAIL + " more", "only the tail at the very end");
  assert.equal(ownWords(null), "");
});

/** A fake ctx for pairedConversationApi: answers by URL, records each call. */
function pairedCtx(answers) {
  const calls = [];
  return { calls, api: async (u, o) => { calls.push([u, o]); for (const [re, a] of answers) if (re.test(u)) { if (a instanceof Error) throw a; return typeof a === "function" ? a(u, o) : a; } return null; } };
}
const pairedWho = { machine: "peer", seat: "work-builder@peerwork", agent: "work-builder", machineName: "Build VM" };

test("pairedConversationApi read: its current session through home's Core, the person's words unwrapped, Send only where typing is on", async () => {
  const current = { ok: true, current: true, messages: [
    { from: "me", text: sentText("What's next?", "Maya"), at: "2026-12-14T10:00:00.000Z" },
    { from: "agent", text: "The server is up.\n\nSee /home/me/NOTES.md", at: "2026-12-14T10:00:05.000Z" },
    { from: "other", sender: "OpenRig", text: "Notice" }] };
  const ctx = pairedCtx([[/\/current$/, current], [/\/talk\?only=typing$/, { ok: true, typing: "on" }]]);
  const api = pairedConversationApi(ctx, pairedWho);
  const ac = new AbortController();
  const r = await api.read({ signal: ac.signal });
  assert.deepEqual(r, { canSend: true, messages: [
    { from: "me", text: "What's next?", at: "2026-12-14T10:00:00.000Z", by: "person", byName: "Maya" },   // typed by Maya: hers, by name
    { from: "agent", text: "The server is up.\n\nSee /home/me/NOTES.md", at: "2026-12-14T10:00:05.000Z" },
    { from: "other", sender: "OpenRig", text: "Notice" }] });
  assert.deepEqual(ctx.calls.map(([u]) => u).sort(), ["/api/places/machinetalk/peer/work-builder%40peerwork/talk?only=typing",
    "/api/studio/machines/peer/agents/work-builder%40peerwork/current"]);
  assert.ok(ctx.calls.every(([, o]) => o?.signal === ac.signal), "the page's own signal (its time limit) goes to each read");
  await api.read({});
  assert.equal(ctx.calls.filter(([u]) => u.includes("only=typing")).length, 1, "the typing word is read once, with the first read");
  assert.equal(api.pathLinks, false, "its paths are on its machine, never links here");
  assert.equal(api.latest, null, "no cheap change check there: the page re-reads on its plain clock");

  {
    const off = pairedConversationApi(pairedCtx([[/\/current$/, current], [/only=typing/, { ok: true, typing: "off" }]]), pairedWho);
    const offRead = await off.read({});
    assert.equal(offRead.canSend, false, "off: request-only");
    // Why it's request-only goes with the read, so the locked box can say it (its machine doesn't let Studio type).
    assert.equal(offRead.typing, "off"); assert.equal(typeof offRead.machine, "string");
    const unknown = pairedConversationApi(pairedCtx([[/\/current$/, current], [/only=typing/, { ok: true, typing: "unknown" }]]), pairedWho);
    assert.equal("canSend" in await unknown.read({}), false, "unknown: left unknown, so Send stays open (fail open)");
  }
  const unread = pairedConversationApi(pairedCtx([[/\/current$/, current], [/only=typing/, new Error("down")]]), pairedWho);
  assert.equal("canSend" in await unread.read({}), false, "a typing word that can't be read: unknown, never 'off'");
  assert.deepEqual((await pairedConversationApi(pairedCtx([[/\/current$/, { ok: true, none: true }], [/only=typing/, { typing: "on" }]]), pairedWho).read({})),
    { canSend: true, messages: [] }, "nothing recorded yet: an empty conversation, not a failure");
});

test("pairedConversationApi read: a failed /current read is the Conversation's failure line", async () => {
  const typing = [/only=typing/, { typing: "on" }];
  assert.deepEqual(await pairedConversationApi(pairedCtx([[/\/current$/, { ok: false, why: "Build VM refused the read." }], typing]), pairedWho).read({}),
    { ok: false, why: "Build VM refused the read." }, "the server's own words (a failed read never decides Send: it fails open)");
  for (const a of [null, new Error("down"), { ok: false }]) {
    assert.deepEqual(await pairedConversationApi(pairedCtx([[/\/current$/, a], typing]), pairedWho).read({}),
      { ok: false, why: TWORDS.currentCant("work-builder", "Build VM") }, String(a?.message ?? JSON.stringify(a)));
  }
  assert.equal(TWORDS.currentCant("work-builder", "Build VM"), "work-builder's conversation couldn't be read from Build VM.");
  assert.doesNotMatch(TWORDS.currentCant("a", "b"), /just now/, "a refused credential lasts");
  assert.equal((await pairedConversationApi(pairedCtx([[/\/current$/, null], typing]), { ...pairedWho, machineName: undefined }).read({})).why,
    TWORDS.currentCant("work-builder", "peer"), "no name: the machine's id");
});

test("pairedConversationApi send: through machinetalk, in the local page's answer shapes; never 'failed' for a maybe", async () => {
  const sendWith = async (a) => { const ctx = pairedCtx([[/\/talk$/, a]]); const r = await pairedConversationApi(ctx, pairedWho).send({ text: "hi", about: null }); return { r, ctx }; };
  const { r, ctx } = await sendWith({ ok: true, outcome: "delivered", sentLine: "Sent: hi" });
  assert.deepEqual(r, { ok: true, delivered: true });
  assert.deepEqual(ctx.calls, [["/api/places/machinetalk/peer/work-builder%40peerwork/talk", { method: "POST", body: { text: "hi" } }]], "only the words; machinetalk adds who and where");
  for (const a of [{ ok: false, outcome: "unknown" }, null, { status: 0 }, { ok: true }, new Error("dropped")])
    assert.deepEqual((await sendWith(a)).r, { unknown: true }, String(a?.message ?? JSON.stringify(a)));
  const off = { ok: false, outcome: "typing-off", why: "protected_target" };
  assert.deepEqual((await sendWith(off)).r, { ok: false, why: talkWords(off, { agent: "work-builder", machine: "Build VM" }).words });
  assert.equal((await sendWith(off)).r.why, TWORDS.typingOff("work-builder", "Build VM"));
  assert.deepEqual((await sendWith({ ok: false, outcome: "busy" })).r, { ok: false, why: TWORDS.busy("work-builder", "Build VM") });
});

test("pairedConversationApi earlier sessions: through home's Core, by the id Core listed", async () => {
  const ctx = pairedCtx([[/./, { ok: true }]]);
  const api = pairedConversationApi(ctx, pairedWho);
  await api.sessions({ signal: null }); await api.earlier("01M9 C/S", {});
  assert.deepEqual(ctx.calls.map(([u]) => u), ["/api/studio/machines/peer/agents/work-builder%40peerwork/sessions",
    "/api/studio/machines/peer/agents/work-builder%40peerwork/earlier?session=01M9%20C%2FS"]);
});

test("another machine's agent: the seat stopping or starting under an open tab reads its state again; the box takes no more than machinetalk carries", async () => {
  const { pairedConversationApi, TALK_MAX } = await import("../web/places/agents/machine-seat.mjs");
  let answer = { ok: true, current: true, messages: [] }, sessions = 0;
  const ctx = { api: async (u) => (String(u).includes("only=typing") ? { ok: true, typing: "on" } : answer) };
  const api = pairedConversationApi(ctx, { machine: "peer", seat: "b@p", agent: "b" }, { onSession: () => { sessions++; } });
  await api.read({}); assert.equal(sessions, 0, "the first read is the baseline");
  answer = { ok: true, supported: true, none: true }; await api.read({}); assert.equal(sessions, 1, "stopped: read its state again");
  await api.read({}); assert.equal(sessions, 1, "still stopped: nothing new");
  answer = { ok: true, current: true, messages: [] }; await api.read({}); assert.equal(sessions, 2, "started again");
  assert.equal(api.maxText, TALK_MAX);
});

test("another machine's agent: a late unconfirmed send says a second send could arrive twice, and its button says 'anyway' (a local one is unchanged)", async () => {
  const { pairedConversationApi } = await import("../web/places/agents/machine-seat.mjs");
  const { ECHO_WORDS } = await import("../web/places/agents/index.mjs");
  assert.equal(pairedConversationApi({ api: async () => null }, { machine: "peer", seat: "b@p", agent: "b" }).oneDelivery, false);
  assert.match(ECHO_WORDS.lateTwice, /could send it twice/); assert.equal(ECHO_WORDS.againAnyway, "Send again anyway");
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(src, /e\.phase === "unconfirmed" && api\.oneDelivery === false \? ECHO_WORDS\.lateTwice : ECHO_WORDS\.late/);
  assert.match(src, /api\.oneDelivery === false \? ECHO_WORDS\.againAnyway : ECHO_WORDS\.again/);
  assert.match(src, /oneDelivery: true,[\s\S]{0,120}\.\.\.\(opts\.api \?\? \{\}\)/, "a local agent's send keeps its own words");
});

// A gateway's 5xx after a send may have arrived; another machine's links never resolve here; a stop or
// start re-enters the page so Earlier is read again; its own slower read clock.
test("another machine's agent: a 5xx with no outcome is Not confirmed, never Not sent", async () => {
  const { pairedConversationApi } = await import("../web/places/agents/machine-seat.mjs");
  for (const status of [502, 504, 524, 500]) {
    const api = pairedConversationApi({ api: async () => ({ ok: false, status }) }, { machine: "peer", seat: "b@p", agent: "b" });
    assert.deepEqual(await api.send({ text: "hi" }), { unknown: true }, String(status));
  }
  const refused = pairedConversationApi({ api: async () => ({ ok: false, status: 403, outcome: "typing-off" }) }, { machine: "peer", seat: "b@p", agent: "b" });
  assert.equal((await refused.send({ text: "hi" })).ok, false, "a refusal with its outcome is still Not sent, with its words");
});

test("another machine's agent: its messages' files and links are never looked up in this Studio", async () => {
  const { pairedConversationApi, PAIRED_READ_MS } = await import("../web/places/agents/machine-seat.mjs");
  const { markdown } = await import("../web/shell/markdown.mjs");
  const api = pairedConversationApi({ api: async () => null }, { machine: "peer", seat: "b@p", agent: "b" });
  assert.equal(api.localFiles, false); assert.equal(api.appLinks, false); assert.equal(api.pathLinks, false);
  assert.ok(api.plainMs === PAIRED_READ_MS && PAIRED_READ_MS >= 8000, "a slower read clock than a local agent's");
  const asked = [];
  const ctx = { api: async (u) => { asked.push(String(u)); return null; }, href: (t) => `/x?${encodeURIComponent(JSON.stringify(t))}` };
  await markdown("See [notes](/home/me/NOTES.md) and ![shot](/home/me/shot.png) and /home/me/plan.md", { ctx, breaks: true, pathLinks: api.pathLinks, localFiles: api.localFiles, appLinks: api.appLinks }).catch(() => null);
  assert.deepEqual(asked.filter((u) => /\/files\//.test(u)), [], "no lookups through this Studio's files");
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.equal((src.match(/pathLinks: api\.pathLinks, localFiles: api\.localFiles, appLinks: api\.appLinks \}/g) ?? []).length, 2, "both of conversation()'s markdown calls carry them");
  assert.match(src, /timer = setTimeout\(poll, plain \? api\.plainMs \?\? CONV_PLAIN_MS : 2000\);/);
});

test("another machine's agent: a stop or start under an open tab enters the page again (its chip, conversation and Earlier read anew)", () => {
  const page = fs.readFileSync(new URL("../web/places/agents/machines.mjs", import.meta.url), "utf8");
  assert.match(page, /const onSession = \(\) => \{ if \(!signal\.aborted\) ctx\.go\(ctx\.href\(\{ agent: route\.agent, \.\.\.\(route\.tab \? \{ tab: route\.tab \} : \{\}\) \}\), \{ replace: true \}\); \};/);
});

// Truthful attribution in the shared room: a teammate's message sent through Studio shows as theirs (their name), never as the viewer's own.
test("another machine's agent: a message someone else typed through Studio carries their name, never drawn as the viewer's own", async () => {
  const { pairedConversationApi, sentBy, TALK_TAIL } = await import("../web/places/agents/machine-seat.mjs");
  assert.deepEqual(sentBy({ from: "me", text: `From Sam Lee, through Studio:\nShip it.${TALK_TAIL}` }), { from: "me", text: "Ship it.", by: "person", byName: "Sam Lee" });
  assert.deepEqual(sentBy({ from: "me", text: `Ship it.${TALK_TAIL}` }), { from: "me", text: "Ship it." }, "the viewer's own send: no name added");
  const msgs = [{ from: "me", text: `From Sam Lee, through Studio:\nShip it.${TALK_TAIL}` }, { from: "me", text: `Mine.${TALK_TAIL}` }, { from: "agent", text: "On it." }];
  const api = pairedConversationApi({ api: async (u) => (String(u).includes("only=typing") ? { typing: "on" } : { ok: true, current: true, messages: msgs }) }, { machine: "peer", seat: "b@p", agent: "b" });
  const r = await api.read({});
  assert.equal(r.messages[0].byName, "Sam Lee"); assert.equal(r.messages[0].text, "Ship it.");
  assert.equal(r.messages[1].byName, undefined); assert.equal(r.messages[2].text, "On it.");
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(src, /m\.from === "me" \? \(m\.byName \? html`<span class="v2a-lab">\$\{m\.byName\}/, "the bubble draws that name");
});

// A send typed at a desk Studio carries this computer's person on its From line ("human@host"), so it drew as someone else
// in the typer's own view. machinetalk's typing check now says who this viewer's sends are typed as: those are the viewer's own.
test("another machine's agent: the viewer's own From line is their own bubble; anyone else's keeps its name", async () => {
  const { pairedConversationApi, sentBy, TALK_TAIL } = await import("../web/places/agents/machine-seat.mjs");
  assert.deepEqual(sentBy({ from: "me", text: `From human@host, through Studio:\nMine.${TALK_TAIL}` }, "human@host"), { from: "me", text: "Mine." });
  assert.equal(sentBy({ from: "me", text: `From sam@example.com, through Studio:\nTheirs.${TALK_TAIL}` }, "human@host").byName, "sam@example.com");
  const msgs = [{ from: "me", text: `From human@host, through Studio:\nMine.${TALK_TAIL}` }, { from: "me", text: `From sam@example.com, through Studio:\nTheirs.${TALK_TAIL}` }];
  const api = pairedConversationApi({ api: async (u) => (String(u).includes("only=typing") ? { typing: "on", typedAs: "human@host" } : { ok: true, current: true, messages: msgs }) }, { machine: "peer", seat: "b@p", agent: "b" });
  const r = await api.read({});
  assert.equal(r.messages[0].byName, undefined, "mine");
  assert.equal(r.messages[1].byName, "sam@example.com", "theirs, by name");
  const talk = fs.readFileSync(new URL("../server/places/machinetalk.mjs", import.meta.url), "utf8");
  assert.match(talk, /if \(only === "typing"\) return json\(200, \{ ok: true, typing: await typing\(\), typedAs: actedBy \?\? null \}\), true;/);
});

test("another machine's agent: its state is read again, fresh, every PAIRED_STATE_MS while visible (the chip follows a task, a stop or a start)", async () => {
  const { PAIRED_STATE_MS } = await import("../web/places/agents/machine-seat.mjs");
  assert.ok(PAIRED_STATE_MS <= 10_000);
  const page = fs.readFileSync(new URL("../web/places/agents/machines.mjs", import.meta.url), "utf8");
  assert.match(page, /const stateTick = setInterval\(\(\) => \{ if \(globalThis\.document\?\.visibilityState !== "hidden"\) void freshState\(\); \}, PAIRED_STATE_MS\);/);
  assert.match(page, /signal\.addEventListener\("abort", \(\) => clearInterval\(stateTick\), \{ once: true \}\);/);
  assert.match(page, /\/api\/places\/machines\/\$\{encodeURIComponent\(machine\)\}\/agents`, \{ signal, fresh: true \}\)/, "fresh, never the kept read");
});

test("another machine's agent: a send typed at this computer by someone else reads 'Someone at this computer', never the address", async () => {
  const { sentBy, TALK_TAIL, AT_THIS_COMPUTER } = await import("../web/places/agents/machine-seat.mjs");
  assert.equal(AT_THIS_COMPUTER, "Someone at this computer");
  assert.equal(sentBy({ from: "me", text: `From human@host, through Studio:\nHi.${TALK_TAIL}` }, "avery@example.com").byName, AT_THIS_COMPUTER);
  assert.equal(sentBy({ from: "me", text: `From human@host, through Studio:\nHi.${TALK_TAIL}` }, null).byName, AT_THIS_COMPUTER, "typedAs unknown: still never the address");
  assert.equal(sentBy({ from: "me", text: `From human@host, through Studio:\nHi.${TALK_TAIL}` }, "human@host").byName, undefined, "the viewer's own: no label");
});

// CodeRabbit on #5747: a paired agent's refresh takes off what the fresh read leaves out (a limit that's over, a sleep that ended), so a
// woken agent never reads asleep from the earlier read.
test("a paired agent's refresh: a sleep or a limit the fresh read leaves out is taken off; one it carries is kept", async () => {
  const { takeFresh } = await import("../web/places/agents/machines.mjs");
  const a = { seat: "s@r", state: "exited", sleep: { state: "asleep" }, usageLimit: { resetsAt: "x" } };
  takeFresh(a, { seat: "s@r", state: "running" });
  assert.equal(a.state, "running"); assert.equal("sleep" in a, false, "woken: no sleep kept"); assert.equal("usageLimit" in a, false);
  takeFresh(a, { seat: "s@r", state: "exited", sleep: { state: "wake_failed" } });
  assert.deepEqual(a.sleep, { state: "wake_failed" }, "a fresh sleep is kept");
});

test("a locked request box's tooltip says why: its machine doesn't let Studio type, or can't be checked; else none", async () => {
  const { requestOnlyHint, CWORDS } = await import("../web/places/agents/index.mjs");
  assert.equal(requestOnlyHint("off", "lead", "Build VM"), CWORDS.requestOnlyOff("lead", "Build VM"));
  assert.match(requestOnlyHint("off", "lead", "Build VM"), /^Build VM doesn't let Studio type to its agents, so this goes as a queue request\. lead picks it up/);
  assert.match(requestOnlyHint("unknown", "lead", "Build VM"), /^Studio can't check Build VM right now, so this goes as a queue request\./);
  assert.equal(requestOnlyHint(null, "lead", "Build VM"), "", "not locked for a reason: no tooltip");
});

test("a Talk send held on that machine for the agent's half-typed message is the held bubble, never Not sent with Retry (a retry would be typed too)", async () => {
  const sendWith = async (a) => pairedConversationApi(pairedCtx([[/\/talk$/, a]]), pairedWho).send({ text: "hi", about: null });
  const waits = await sendWith({ ok: false, outcome: "held", waits: true, code: "draft_input_busy" });
  assert.deepEqual([waits.ok, waits.held, waits.waits, waits.heldId, waits.code], [false, true, true, undefined, "draft_input_busy"], "no held id: another machine's held message can't be cancelled from here");
  assert.match(waits.why, /terminal input on .* is busy/);
  assert.match(waits.heldLine, /terminal input on .* is busy/, "the held bubble's line names the machine");
  const unknown = await sendWith({ ok: false, outcome: "held", waits: true, code: "draft_input_unknown" });
  assert.equal(unknown.code, "draft_input_unknown", "the reason reaches the held bubble"); assert.doesNotMatch(unknown.why, /half-typed/);
  const notReplayed = await sendWith({ ok: false, outcome: "held", waits: false });
  assert.deepEqual([notReplayed.ok, notReplayed.held], [false, undefined], "held for anything else: nothing replays it, so it's Not sent, with Retry");
});

// A paired agent's read that never reached this Studio (status 0, a restart to add an
// app) or that a gateway answered for (unreached) says so, as a local agent's does, so the Conversation's line stays blank under the band.
test("pairedConversationApi read: a no-answer or an unreached answer is forwarded as one; another failure keeps its words only", async () => {
  const { readLine } = await import("../web/places/agents/index.mjs");
  const typing = [/only=typing/, { typing: "on" }];
  const down = await pairedConversationApi(pairedCtx([[/\/current$/, { ok: false, status: 0, why: "This machine isn't answering." }], typing]), pairedWho).read({});
  assert.deepEqual(down, { ok: false, why: "This machine isn't answering.", status: 0, unreached: false });
  assert.equal(readLine(down), "", "the band says it; the line doesn't");
  const gw = await pairedConversationApi(pairedCtx([[/\/current$/, { ok: false, status: 502, unreached: true, why: "Studio isn't answering." }], typing]), pairedWho).read({});
  assert.deepEqual([gw.status, gw.unreached, readLine(gw)], [502, true, ""]);
  const refused = await pairedConversationApi(pairedCtx([[/\/current$/, { ok: false, status: 409, why: "Build VM refused the read." }], typing]), pairedWho).read({});
  assert.deepEqual(refused, { ok: false, why: "Build VM refused the read." }, "a paired machine that answered, and refused: its reason, as before");
  assert.equal(readLine(refused), "The conversation couldn't be read: Build VM refused the read.");
});

test("a paired conversation read too slow for the link passes box-chat's code on, and names its machine for the page's words", async () => {
  const ctx = { api: async (/** @type {string} */ p) => (/\/current$/.test(p) ? { ok: false, why: "The link to that machine is too slow to read this conversation just now. Trying again…", error: "conversation_too_slow" } : { ok: true, typing: "off" }) };
  const api = pairedConversationApi(ctx, { machine: "studio-mac", seat: "lead@team", agent: "lead", machineName: "Studio Mac" });
  const r = await api.read({});
  assert.equal(r.ok, false);
  assert.equal(r.error, "conversation_too_slow");
  assert.equal(api.machineName, "Studio Mac");
});

test("pairedConversationApi older and later keep a page's unconfirmed mark, so it's shown and never counts as read", async () => {
  const page = { ok: true, unconfirmed: true, messages: [{ from: "agent", text: "Somewhere back" }] };
  const api = pairedConversationApi(pairedCtx([[/\/current\?/, page]]), pairedWho);
  const back = await api.older({ before: 5000 }, {}), fwd = await api.later({ forward: 2000, forwardUntil: 9000 }, {});
  assert.equal(back.unconfirmed, true); assert.equal(fwd.unconfirmed, true);
  assert.deepEqual(back.messages, page.messages); assert.deepEqual(fwd.messages, page.messages);
  const plain = pairedConversationApi(pairedCtx([[/\/current\?/, { ok: true, messages: [] }]]), pairedWho);
  assert.equal((await plain.older({ before: 5000 }, {})).unconfirmed, undefined, "a confirmed page carries no mark");
});

test("another machine's typing check: only on or off decides; no answer (or unknown) leaves it unknown, so Send stays open", async () => {
  const who = { machine: "m1", seat: "lead@team", agent: "lead" };
  const api = (typing) => pairedConversationApi({ api: async (p) => (p.includes("/talk?only=typing") ? typing : { ok: true, messages: [] }) }, who);
  assert.equal("canSend" in await api(null).read({}), false, "no answer: unknown");
  assert.equal("canSend" in await api({ ok: false, why: "x" }).read({}), false, "a failed check: unknown");
  assert.equal("canSend" in await api({ ok: true, typing: "unknown" }).read({}), false, "the machine can't tell: unknown");
  assert.equal((await api({ ok: true, typing: "off" }).read({})).canSend, false, "off: request-only");
  assert.equal((await api({ ok: true, typing: "on" }).read({})).canSend, true);
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(src, /if \(r\.ok !== false && typeof r\.canSend === "boolean"\) canSend = r\.canSend;/, "the composer changes Send only on a yes or a no");
});
