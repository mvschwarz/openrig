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
  assert.match(h, /data-app-chat-pick/); assert.ok(h.includes(AWORDS.chatPickLine), "the choice line");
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
  assert.match(src, /await agents\.conversation\(box, agent, \{\}, ctx, tabSignal, \{ canSend: v\.canSend, followState: true,/);
});

test("Talk to <keeper> (the row and the phone's menu) opens the conversation beside the app, not the Agents page", async (t) => {
  const p = page([BOARD]); t.after(() => p.done());
  await p.open("board");
  assert.match(p.el.innerHTML, /<button class="or-btn small" type="button" data-app-talk data-app-talk-name="keeper" aria-pressed="false" aria-label="Talk to keeper" title="Talk to keeper">Talk to<\/button>/);
  p.part("[data-app-talk]").onclick();
  assert.deepEqual(p.peeks, [{ kind: "app-agent", ref: "keeper@team" }], "the row's button opens it beside the app");
  assert.match(p.el.innerHTML, /<a role="menuitem" href="\/apps\/board\?peek=app-agent:keeper@team" data-app-talk-menu>Talk to keeper<\/a>/);
  assert.doesNotMatch(p.el.innerHTML, /href="\/agents\/keeper@team"/);
});

test("an app with no agent picked offers Talk to that picks one first (no pick, no skill): never this Studio's lead by default", async (t) => {
  const p = page([LOOSE]); t.after(() => p.done());
  await p.open("loose");
  assert.match(p.el.innerHTML, /<button class="or-btn small" type="button" data-app-talk-choose>Talk to<\/button>/);
  assert.doesNotMatch(p.el.innerHTML, /data-app-talk[ >]|Kept by|Talk to lead/, "the lead isn't the app's agent unless someone picks it");
  assert.match(p.el.innerHTML, /Agent: <span class="ap-agent-name">none<\/span> · <button class="ap-agent-btn" type="button" data-app-agent-open>Choose<\/button>/);
});

test("Talk to names a kernel agent as the person knows it: Talk to Operator, not Talk to operator-agent, and Agent: Operator", async (t) => {
  const p = page([{ ...LOOSE, by: "operator-agent@kernel" }]); t.after(() => p.done());
  await p.open("loose");
  assert.match(p.el.innerHTML, /data-app-talk data-app-talk-name="Operator" aria-pressed="false" aria-label="Talk to Operator" title="Talk to Operator">Talk to<\/button>/);
  assert.match(p.el.innerHTML, /Agent: <span class="ap-agent-name" title="Operator">Operator<\/span> · <button class="ap-agent-btn" type="button" data-app-agent-open>Change<\/button>/);
  p.part("[data-app-talk]").onclick();
  assert.deepEqual(p.peeks, [{ kind: "app-agent", ref: "operator-agent@kernel" }], "it still opens the seat itself");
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

test("Talk to <keeper> is pressed while that conversation is open, and pressing it again closes it", async (t) => {
  const p = page([BOARD]); t.after(() => p.done());
  await p.open("board", { peek: "app-agent:keeper@team" });
  assert.match(p.el.innerHTML, /<button class="or-btn small" type="button" data-app-talk data-app-talk-name="keeper" aria-pressed="true" aria-label="Talk to keeper" title="Talk to keeper">Talk to<\/button>/, "opened at its address: pressed");
  const talk = p.part("[data-app-talk]");
  talk.onclick();
  assert.deepEqual(p.went.at(-1), ["/apps/board", true], "pressed again: the app alone, as the drawer's ✕ leaves it");
  assert.equal(p.peeks.length, 0);
  p.drawer(null);
  assert.equal(talk.getAttribute("aria-pressed"), "false", "the drawer closed (its ✕, Esc, or this button): not pressed");
  talk.onclick();
  assert.deepEqual(p.peeks, [{ kind: "app-agent", ref: "keeper@team" }], "not pressed: it opens the conversation");
  p.drawer("app-agent:keeper@team");
  assert.equal(talk.getAttribute("aria-pressed"), "true", "the drawer opened on the keeper's conversation (this button or the app's open-agent)");
  p.drawer("app-agent:lead@team");
  assert.equal(talk.getAttribute("aria-pressed"), "false", "another agent's conversation, or the About page: not the keeper's");
  p.drawer("app-about:board");
  assert.equal(talk.getAttribute("aria-pressed"), "false");
  await p.open("board");
  assert.match(p.el.innerHTML, /data-app-talk data-app-talk-name="keeper" aria-pressed="false"/, "opened without it: not pressed");
  const css = fs.readFileSync(new URL("../web/kit/components.css", import.meta.url), "utf8");
  assert.match(css, /\.or-btn\[aria-pressed="true"\], \.or-btn\[aria-pressed="true"\]:hover \{/, "the kit's pressed button");
});

test("the conversation sits beside the app, not over it: the sidebar folds for the app's room, and a click on the app leaves it open", () => {
  assert.deepEqual(place.sideBySide, ["app-agent"], "only the conversation; an app's About is a reading a click outside closes");
  const css = fs.readFileSync(new URL("../web/shell/studio.css", import.meta.url), "utf8");
  // No drop shadow over the app's edge (the kit's beside drawer has one), and the drawer's head on the app's 40px header bar.
  assert.match(css, /@media \(min-width: 768px\)\{\n\s+#studio #viewer\[data-peek\^="app-agent:"\] > \.or-drawer\{box-shadow:inset 1px 0 0 var\(--or-line\);padding-top:0\}\n\s+#studio #viewer\[data-peek\^="app-agent:"\] \.vh3\{min-height:40px;padding-block:0\}/);
  assert.match(css, /\.ap-head\{[^}]*min-height:40px/, "the app's header bar it lines up with");
  // The app's width beside it at 1440 and 1280: the window less the 44px tool strip, the folded sidebar's 28px for », and the 440px drawer.
  // The wide strip's width is the kit's own (openrig-shell.mjs: icons only, unless the person shows labels).
  const shell = fs.readFileSync(new URL("../web/kit/openrig-shell.mjs", import.meta.url), "utf8");
  const strip = Number(/:host\(:not\(\[narrow\]\):not\(\[tool-labels\]\)\) \.ors-tools \{ width: var\(--or-toolstrip-compact, (\d+)px\)/.exec(shell)?.[1]), pad = Number(/\.vmain\.colpad\{padding-left:(\d+)px\}/.exec(css)?.[1]);
  const drawer = Number(/#viewer \.or-drawer\.st-viewer\{width:(\d+)px/.exec(css)?.[1]);
  assert.deepEqual([1440, 1280].map((w) => w - strip - pad - drawer), [928, 768]);
});

test("on a phone the conversation's way back reads \u2039 <app name> in place of the small \u2715", async (t) => {
  const p = page([BOARD], { agents: ROSTER }); t.after(() => p.done());
  await p.open("board", { peek: "app-agent:keeper@team" });
  assert.equal(await A.appNameHere?.(p.ctx, new AbortController().signal), "Board", "the open app's name, from the page's own list");
  const el = { _$litPart$: { _$AI: () => {} } };
  const head = await place.peek(el, { kind: "app-agent", ref: "ghost@nowhere" }, { ...p.ctx, peek: () => {} }, new AbortController().signal);
  assert.equal(head?.back, "Board", "the drawer's head names the app it goes back to");
  await p.open("");
  assert.equal(await A.appNameHere(p.ctx, new AbortController().signal), "", "on the Apps page there's no app to name");
  const app = fs.readFileSync(new URL("../web/shell/app.mjs", import.meta.url), "utf8"), css = fs.readFileSync(new URL("../web/shell/studio.css", import.meta.url), "utf8");
  assert.match(app, /<button class="or-drawer-back vback" type="button" data-drawer-close>\u2039 \$\{esc\(h\.back\)\}<\/button>/, "the kit's drawer back, closing through the drawer's own close");
  assert.match(css, /@media \(max-width: 767px\)\{\n\s+#viewer \.vh3 > \.vback\{display:inline-flex;min-height:40px\}[\s\S]*?#viewer \.vh3:has\(> \.vback\) #vx\{display:none\}/, "a phone: the way back in place of \u2715");
  assert.match(css, /#viewer \.vh3 > \.vback\{display:none;flex:none;margin:0\}/, "wider, the \u2715 as before");
  // The app's chat on a phone: just the agent's name; "Talk to" cut it to "TALK TO desig…", and the way back already names the app.
  assert.match(css, /@media \(max-width: 767px\)\{[\s\S]*?#studio #viewer\[data-peek\^="app-agent:"\] #viewer-title > \.lab\{display:none\}[\s\S]*?\n\}/, "a phone: the chat's title is the agent's name alone");
});

test("an agent's name in Talk to is the one the person knows: a kernel member by the kernel's own names, any other seat by its short name", async () => {
  const { seatName } = await import("../web/places/apps/index.mjs");
  assert.equal(seatName("queue-worker@kernel"), "Queue worker");
  assert.equal(seatName("operator-agent@kernel"), "Operator");
  assert.equal(seatName("advisor-lead@kernel"), "Advisor");
  assert.equal(seatName("dev-build@starter"), "dev-build");
});

test("the pick step opened from a closed phone menu gives the keyboard back to that menu's button, not to its hidden item", () => {
  const src = fs.readFileSync(new URL("../web/places/apps/agent-pick.mjs", import.meta.url), "utf8");
  assert.match(src, /opener\.offsetParent !== null && !opener\.closest\("details:not\(\[open\]\)"\) \? opener/);
  assert.match(src, /opener\?\.closest\?\.\("details"\)\?\.querySelector\("summary"\)/, "the menu's own button otherwise");
});

test("a pick or an archive draws the app again from Core's record, with the drawer open too (not only closing the drawer)", () => {
  const went = [], go = (u, o) => went.push([u, o.replace]);
  A.drawAgain(go, "/apps/board", "https://studio.example/apps/board?peek=app-agent:keeper@team");
  assert.deepEqual(went, [["/apps/board", true], ["/apps/board", true]], "the drawer closes, then the same address draws the page");
  went.length = 0;
  A.drawAgain(go, "/apps/board", "https://studio.example/apps/board");
  assert.deepEqual(went, [["/apps/board", true]], "no drawer: the same address once");
  const src = fs.readFileSync(new URL("../web/places/apps/index.mjs", import.meta.url), "utf8");
  assert.match(src, /if \(talk && seat\) TALK_AFTER\.set\(a\.id, seat\);\n\s+redrawApp\(\);/, "the pick's done redraws");
  assert.match(src, /if \(a\.archived && a\.by\) \{ ARCH_LINE\.set\(a\.id, said\); redrawApp\(\); return; \}/, "an archive that took the agent away redraws");
});


// An agent with a Terminal but no Conversation here (a Pi seat, or one whose conversation isn't recorded yet) opens in the drawer too: on its
// Terminal, with the Conversation tab saying why. One with neither still says why, with its page.
test("chatOf: an agent with a Terminal but no Conversation opens in the drawer on its Terminal; the Conversation tab says why", async () => {
  const pi = { id: "pi@team", name: "pi", capabilities: { conversation: false, terminal: true } };
  const v = await chatOf("pi@team", ctxFor({ canSend: true, agents: [pi] }), new AbortController().signal);
  assert.equal(v.agent?.id, "pi@team", "its drawer opens");
  assert.deepEqual(v.head, { kind: "Talk to", name: "pi", fullHref: "/agents/pi@team" });
  const none = await chatOf("quiet@team", ctxFor(ROSTER), new AbortController().signal);
  assert.equal(none.agent, undefined, "neither: still the line with its page");
  const src = fs.readFileSync(new URL("../web/places/apps/index.mjs", import.meta.url), "utf8");
  assert.match(src, /const term = !!agent\.capabilities\?\.terminal, conv = !!agent\.capabilities\?\.conversation;/);
  assert.match(src, /if \(!conv\) \{ render\(html`<p class="v2-sub" role="status" data-app-chat-none>\$\{AWORDS\.chatNoConv\(name\)\} <a class="or-link" href=\$\{ctx\.href\(\{ agent: agent\.id \}\)\}>\$\{AWORDS\.chatOpenPage\}<\/a><\/p>`, box\); return; \}/, "the Conversation tab says why");
  assert.match(src, /void show\(term && \(talkTab === "term" \|\| !conv\) \? "term" : "conv"\)/, "it opens on its Terminal");
});
