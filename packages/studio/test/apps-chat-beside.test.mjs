// Talking to an agent beside an open app: "Talk to <keeper>" and an app's {t:"open-agent", seat?} open that agent's conversation in the
// Studio's one drawer (?peek=app-agent:<id>) instead of leaving for the Agents page, so the app stays on screen while the agent changes it.
// No seat: the keeper's (else the lead's). A seat this Studio doesn't list opens it with no one picked, never an error.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as A from "../web/places/apps/index.mjs";
const place = A.default, AWORDS = A.AWORDS;
const need = (k) => { assert.equal(typeof A[k], "function", `the place has ${k}`); return A[k]; };
const chatRef = (...x) => need("chatRef")(...x), chatOf = (...x) => need("chatOf")(...x);
import { toHtml } from "./browser/tpl-string.mjs";
import { page } from "./apps-frame-harness.mjs";

const BOARD = { id: "board", name: "Board", frame: "/surfaces/board.html", by: "keeper@team", archived: false };
const LOOSE = { id: "loose", name: "Loose", frame: "/surfaces/loose.html", archived: false };
const ROSTER = { canSend: true, agents: [
  { id: "keeper@team", name: "keeper", capabilities: { conversation: true } },
  { id: "lead@team", name: "lead", capabilities: { conversation: true } },
  { id: "quiet@team", name: "quiet", capabilities: { conversation: false } },
] };
const ctxFor = (answer, peeks = []) => ({ api: async (u) => { assert.equal(u, "/api/studio/agents"); return answer; }, href: (r) => `/agents/${r.agent}`, peek: (x) => peeks.push(x) });

test("chatRef: the seat asked for, else the app's keeper, else the lead", () => {
  assert.equal(chatRef("dev@team", BOARD, "lead@team"), "dev@team");
  assert.equal(chatRef(undefined, BOARD, "lead@team"), "keeper@team");
  assert.equal(chatRef("  ", LOOSE, "lead@team"), "lead@team");
  assert.equal(chatRef(null, LOOSE, null), "-", "no one to name: the drawer opens with no one picked");
  assert.equal(chatRef(7, LOOSE, "lead@team"), "lead@team");
});

test("chatOf: a listed agent with a conversation is drawn with the Agents page's conversation, headed Talk to <name>, Open full to its page", async () => {
  const v = await chatOf("keeper@team", ctxFor(ROSTER), new AbortController().signal);
  assert.deepEqual(v.head, { kind: "Talk to", name: "keeper", fullHref: "/agents/keeper@team" });
  assert.equal(v.agent.id, "keeper@team"); assert.equal(v.canSend, true);
  assert.equal((await chatOf("keeper@team", ctxFor({ ...ROSTER, canSend: false }), new AbortController().signal)).canSend, false, "the host decides whether it sends");
});

test("chatOf: an unknown seat opens it with no one picked: a choice of the agents that keep a conversation, never an error", async () => {
  const peeks = [];
  const v = await chatOf("ghost@nowhere", ctxFor(ROSTER, peeks), new AbortController().signal);
  assert.deepEqual(v.head, { kind: "Talk to", name: "an agent" });
  const h = toHtml(v.tpl);
  assert.match(h, /data-app-chat-pick/); assert.match(h, new RegExp(AWORDS.chatPickLine.replace(/[?]/g, "\\?")));
  assert.match(h, /data-app-chat-agent="keeper@team">keeper<\/button>/); assert.match(h, /data-app-chat-agent="lead@team">lead<\/button>/);
  assert.doesNotMatch(h, /quiet@team/, "only agents with a conversation to show");
  const none = await chatOf("-", ctxFor({ agents: [ROSTER.agents[2]] }), new AbortController().signal);
  assert.match(toHtml(none.tpl), /data-app-chat-none>No agent here has a conversation to show yet\./);
});

test("chatOf: an agent without a conversation says so with its page; a failed read says that", async () => {
  const quiet = await chatOf("quiet@team", ctxFor(ROSTER), new AbortController().signal);
  assert.equal(quiet.agent, undefined);
  assert.match(toHtml(quiet.tpl), /quiet’s conversation isn’t available here\. <a class="or-link" href="\/agents\/quiet@team">Open its page<\/a>/);
  const failed = await chatOf("keeper@team", ctxFor({ ok: false, why: "down" }), new AbortController().signal);
  assert.match(toHtml(failed.tpl), /data-app-chat-unread>Your agents couldn’t be read just now\./);
  assert.equal(await chatOf("keeper@team", ctxFor(ROSTER), AbortSignal.abort()), null);
});

test("the place draws the app-agent peek: the choice in the drawer, or the agent's own conversation", async () => {
  assert.ok(place.peekKinds.includes("app-agent"));
  let drawn = "";
  const el = { _$litPart$: { _$AI: (v) => { drawn = toHtml(v); } } };
  const head = await place.peek(el, { kind: "app-agent", ref: "ghost@nowhere" }, ctxFor(ROSTER), new AbortController().signal);
  assert.deepEqual(head, { kind: "Talk to", name: "an agent" }); assert.match(drawn, /data-app-chat-pick/);
  const src = fs.readFileSync(new URL("../web/places/apps/index.mjs", import.meta.url), "utf8");
  assert.match(src, /const agents = await import\("\.\.\/agents\/index\.mjs"\)/, "the Agents page's Conversation, not a second chat");
  assert.match(src, /await agents\.conversation\(box, v\.agent, \{\}, ctx, signal, \{ canSend: v\.canSend \}\)/);
});

test("Talk to <keeper> (the row and the phone's menu) opens the conversation beside the app, not the Agents page", async (t) => {
  const p = page([BOARD]); t.after(() => p.done());
  await p.open("board");
  assert.match(p.el.innerHTML, /<a class="or-btn small" href="\/apps\/board\?peek=app-agent:keeper@team" data-app-talk>Talk to keeper<\/a>/);
  assert.match(p.el.innerHTML, /<a role="menuitem" href="\/apps\/board\?peek=app-agent:keeper@team" data-app-talk-menu>Talk to keeper<\/a>/);
  assert.doesNotMatch(p.el.innerHTML, /href="\/agents\/keeper@team"/);
});

test("open-agent from the app on screen: its keeper, the seat it names, or the lead; already open on that agent, nothing happens", async (t) => {
  const p = page([BOARD, LOOSE]); t.after(() => p.done());
  await p.open("board"); const board = p.frame("Board").contentWindow;
  p.send(board, { t: "open-agent" });
  p.send(board, { t: "open-agent", seat: "ghost@nowhere" });
  assert.deepEqual(p.peeks, [{ kind: "app-agent", ref: "keeper@team" }, { kind: "app-agent", ref: "ghost@nowhere" }]);
  await p.open("board", { peek: "app-agent:keeper@team" });
  p.send(p.frame("Board").contentWindow, { t: "open-agent" });
  assert.equal(p.peeks.length, 2, "the drawer already shows that agent");
  await p.open("loose");
  p.send(p.frame("Loose").contentWindow, { t: "open-agent" });
  assert.deepEqual(p.peeks.at(-1), { kind: "app-agent", ref: "lead@team" }, "no keeper: the lead");
  const before = p.peeks.length;
  p.send(board, { t: "open-agent" });
  assert.equal(p.peeks.length, before, "a background app can't open a conversation over the one on screen");
});

test("at desktop width the app gives the drawer its room (a split, not an overlay); on a phone the drawer is the sheet with its Close", () => {
  const css = fs.readFileSync(new URL("../web/shell/studio.css", import.meta.url), "utf8");
  assert.match(css, /@media \(min-width: 768px\)\{ #studio > openrig-shell:has\(> #viewer\[open\]\[data-peek\^="app-agent:"\]\) \.ap-open\{margin-right:440px\} \}/);
  assert.match(css, /#viewer \.ap-chat\{flex:1;min-height:0;display:flex;flex-direction:column\}/);
});
