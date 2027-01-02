// Conversation continuity: the first message to an
// agent with no conversation yet, and Restart's words promising nothing before Core answers.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { FIRST, CONV_WHY, SESSION_WORDS, boundaryWords, whenWords } from "../web/places/agents/index.mjs";
import { RWORDS, restartSaid } from "../web/places/agents/agent-page.mjs";

const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");

test("an agent with no conversation yet: the line, and where this Studio sends, a first-message form; nowhere else", () => {
  assert.match(src, /if \(a\.conversationWhy === "pending" && canSend\) firstSend\(body\.querySelector\("\[data-conv-why\]"\), a, ctx, signal\);/,
    "only 'pending' (running, not recorded yet), only where sending is on; not-running and no-record keep the line alone");
  const fn = src.slice(src.indexOf("export function firstSend("), src.indexOf("export async function conversation("));
  assert.match(fn, /ctx\.api\(`\/api\/studio\/agents\/\$\{encodeURIComponent\(a\.id\)\}\/send`, \{ method: "POST", body: \{ text \} \}\)/, "the host's own send (it names conversation: null)");
  assert.equal([...fn.matchAll(/method: "POST"/g)].length, 1, "one send per click, never retried");
  assert.match(fn, /status\.textContent = FIRST\.unknown\(a\.name\); box\.addEventListener\("input", \(\) => \{ btn\.disabled = false; \}, \{ once: true \}\); return;/, "a maybe keeps the words, Send off until edited");
  assert.match(fn, /capabilities\?\.conversation\) \{ ctx\.go\(location\.pathname \+ location\.search, \{ replace: true \}\); return; \}/, "the full Conversation takes over once recorded");
  assert.equal(FIRST.unknown("lead"), "We couldn't confirm it was sent. Check lead's terminal before sending again.");
  assert.match(CONV_WHY.pending({ name: "lead" }), /^No conversation yet\./);
});

test("Restart promises nothing before Core answers; the same conversation only on Core's 'resumed'", () => {
  assert.equal(RWORDS.restartBody, "It stops what it's doing and starts again. Its files and what it learned stay.");
  assert.equal(restartSaid("lead", { ok: true, resumed: true }), "lead is back in the same conversation.");
  for (const r of [{ ok: true, state: "fresh" }, { ok: true, state: "rebuilt" }, { ok: true }]) assert.equal(restartSaid("lead", r), "lead started a new session.", JSON.stringify(r));
});

test("the boundary says only what Core reports: resumed none; summary only when Core saw it consumed; 'doesn't remember' only fresh + none", () => {
  const t = "6:52 PM";
  assert.equal(boundaryWords("lead", { continuity: "resumed", recap: "none" }, t), "", "resumed: no line at all");
  assert.equal(boundaryWords("lead", { continuity: "fresh", recap: "none" }, t), "lead started a new session at 6:52 PM. It doesn't remember anything above this line.");
  for (const c of ["fresh", "rebuilt", "forked", null]) assert.equal(boundaryWords("lead", { continuity: c, recap: "consumed" }, t), "lead started a new session at 6:52 PM. It has a summary of the session above, not every detail.", String(c));
  for (const r of ["accepted", "unconfirmed", "delivered"]) assert.equal(boundaryWords("lead", { continuity: "fresh", recap: r }, t), "lead started a new session at 6:52 PM.", `${r}: never 'it has a summary'`);
  for (const c of [null, "adopted", "forked", "rebuilt"]) assert.equal(boundaryWords("lead", { continuity: c, recap: "none" }, t), "lead started a new session at 6:52 PM.", String(c));
  assert.equal(boundaryWords("lead", { continuity: "fresh", recap: "unknown" }, t), "lead started a new session at 6:52 PM.", "an unknown recap never claims 'doesn't remember'");
  // The summary seen in the new session's own record was added at its start; that never says the agent read it.
  for (const c of ["fresh", "rebuilt", null]) assert.equal(boundaryWords("lead", { continuity: c, recap: "seen_in_record" }, t), "lead started a new session at 6:52 PM. A summary of the session above was added at its start.", String(c));
  assert.equal(SESSION_WORDS.gone("lead"), "lead's earlier session is no longer available.");
  assert.equal("cantTell" in SESSION_WORDS, false, "Core's can't-tell says nothing ahead of the conversation; Show asks");
  assert.equal(SESSION_WORDS.earlier("3 Dec, 6:52 PM"), "Earlier session · until 3 Dec, 6:52 PM");
  assert.equal(SESSION_WORDS.earlier(""), "Earlier session", "an end time Core only derived is never shown as 'until'");
  assert.equal(SESSION_WORDS.showEarlier, "Show the earlier session"); assert.equal(SESSION_WORDS.hideEarlier, "Hide the earlier session");
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.ok(src.includes('until = prev.endedAtDerived === true ? "" : whenWords(prev.endedAt ?? s.current?.startedAt);'));
  assert.ok(src.includes('aria-label=${open ? SESSION_WORDS.hideEarlier : SESSION_WORDS.showEarlier}'));
  assert.equal(SESSION_WORDS.cant("lead"), "Couldn't read lead's earlier session just now.");
  const now = new Date(2026, 11, 4, 20, 0), today = new Date(2026, 11, 4, 18, 52).toISOString(), dec3 = new Date(2026, 11, 3, 18, 52).toISOString();
  const tt = (iso) => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  assert.equal(whenWords(today, now), tt(today)); assert.equal(whenWords(dec3, now), `3 Dec, ${tt(dec3)}`); assert.equal(whenWords("nope", now), "");
});

test("the earlier session is its own list above the thread, read once per open; the send matching never sees it", () => {
  assert.match(src, /\$\{v2 && !about \? html`<div class="v2a-earlier" id="earlier"><\/div><div class="v2a-search" id="csearch"><\/div>` : nothing\}<div class=\$\{`conv-b/, "a slot before the thread, not inside it (then the search box)");
  const fn = src.slice(src.indexOf("const earlierEl = "), src.indexOf("const draw = async ({ local = false } = {}) => {"));
  assert.doesNotMatch(fn, /s\.current\.continuity === "resumed"/, "earlier sessions show whenever Core lists them; a resume only adds no line");
  assert.match(fn, /if \(!s \|\| s\.ok === false\) \{ render\(html`<p class="sub" role="status" data-earlier-cant>\$\{SESSION_WORDS\.cant\(a\.name\)\}/, "a failed sessions read is said, with Try again");
  assert.match(fn, /api\.earlier\(prev\.id, \{ signal \}\)/, "by the id Core listed for this agent");
  assert.match(src, /earlier: \([^)]*\) => ctx\.api\(`\$\{base\}\/earlier\?session=\$\{encA\(id\)\}\$\{pageQuery\(page\) \? `&\$\{pageQuery\(page\)\}` : ""\}`, o\)/, "a local agent's: Studio's own earlier route (and a page back's query)");
  assert.match(fn, /earlierTpl\(got\)/); assert.match(fn, /e\.m \? row\(e\.m\)/, "each message still its usual row, inside the same folds as the thread");
  assert.doesNotMatch(fn, /state\.echoes|echoCount|shown/, "never touches the send matching");
});

test("'No conversation yet' gives way to the Conversation once recorded, keeping the first box's words", () => {
  const page = src.slice(src.indexOf("followConversation(el.querySelector(\"#anow\")"), src.indexOf("headActions(el.querySelector(\"#aact\")"));
  assert.match(page, /onConversation: \(\) => \{[^\n]*if \(tab === "conv" && el\.querySelector\("\[data-conv-why\]"\)\) ctx\.go\(location\.pathname \+ location\.search, \{ replace: true \}\); \}/,
    "on the Conversation tab, the recorded conversation redraws the page (it stayed 'No conversation yet' until a reload)");
  const fn = src.slice(src.indexOf("export function firstSend("), src.indexOf("export async function conversation("));
  assert.match(fn, /key = JSON\.stringify\(\[a\.id, ""\]\), drafts = kept\(ctx\), draftKey = "draft:" \+ key/, "the full composer's kept draft (conversation()'s key with no item)");
  assert.match(src.slice(src.indexOf("export async function conversation(")), /const key = JSON\.stringify\(\[a\.id, about\?\.item \?\? \(about \?/, "same key shape on the other side");
  assert.match(fn, /box\.value = drafts\.get\(draftKey, ""\);/, "the words come back");
  assert.match(fn, /box\.value = ""; drafts\.set\(draftKey, ""\);/, "a delivered send clears the kept draft too");
  assert.match(fn, /replace\(\/\\s\*Your draft is kept\\\.\?\\s\*\$\/, ""\)/, "box-chat's 'Your draft is kept.' isn't said twice beside 'Your words are still here.'");
});

test("Restart in About: Core's forecast first; 'Keep it running' then 'Start a new session' when it can't be picked up; the same button after such a stop", () => {
  const page = fs.readFileSync(new URL("../web/places/agents/agent-page.mjs", import.meta.url), "utf8");
  assert.equal(RWORDS.cantResume("lead"), "lead's conversation can't be picked up, so restarting starts a new session.");
  assert.deepEqual([RWORDS.keepRunning, RWORDS.startNew], ["Keep it running", "Start a new session"]);
  assert.match(page, /return p\?\.ok === true && \(p\.intended === "awaiting-decision" \|\| p\.intended === "fresh-primed"\);/, "only Core's forecast of no resume");
  assert.match(page, /const f = await forecast\(\); if \(ask !== null\) return; ask = f \? "fresh" : "restart";/, "the forecast first; a confirm opened meanwhile (Remove) stays");
  assert.match(page, /ask === "fresh" \? html`\$\{btn\("", OFFLINE\.has\(a\?\.state\) \? RWORDS\.cancel : RWORDS\.keepRunning, \(\) => \{ ask = null; draw\(\); \}\)\}\$\{btn\("", RWORDS\.startNew, \(\) => act\("fresh"\), "go"\)\}`/, "Keep it running first; not red");
  assert.match(page, /entry\.offerFresh = r\?\.ok !== true && r\?\.stopped === true && \/unresumable\/i\.test/, "after a stop that couldn't pick it up");
  assert.match(page, /body: what === "fresh" \? \{ fresh: true \} : \{\}/, "a new session only on the person's click");
});

test("earlier replies render, an unreadable earlier session always offers Try again, the can't-resume confirm is titled as a Restart", () => {
  const fn = src.slice(src.indexOf("const earlierEl = "), src.indexOf("const draw = async ({ local = false } = {}) => {"));
  // The bubble body is the markdown cache; draw() fills it only for the current thread, so earlier agent replies could draw empty.
  assert.match(fn, /const renderAll = async \(\/\*\* @type \{any\[\]\} \*\/ list\) => \{\s*for \(const m of list\) \{\s*if \(m\.from === "other"\) continue;\s*mdKeep\.add\(`\$\{m\.from\}\|\$\{m\.text\}`\);[^\n]*\s*if \(md\.has\(`\$\{m\.from\}\|\$\{m\.text\}`\)\) continue;\s*md\.set\(`\$\{m\.from\}\|\$\{m\.text\}`, await markdown\(m\.text,/, "earlier messages get their markdown before they paint");
  const curRender = fn.indexOf("await renderAll(r.messages)"), curGot = fn.indexOf("got = r.messages;");
  assert.ok(curRender >= 0 && curGot >= 0 && curRender < curGot, "filled before got is set (and so before the paint): both present, render first");
  const olderRender = fn.indexOf("if (p.ok) await renderAll(p.messages ?? []);"), olderGot = fn.indexOf("got = [...(p.messages ?? []),");
  assert.ok(olderRender >= 0 && olderGot >= 0 && olderRender < olderGot, "an older page's too (both present, render first)");
  // A record moved aside then put back: Core said gone/readable:false, then readable; the page had no way to read again until a reload.
  assert.match(fn, /else \[err, retry\] = earlierSaid\(r, a\.name\);/, "gone or unreadable still offers Try again (earlierSaid)");
  // Show always asks, rather than trusting the list read at open: readable only feeds a note (gone / can't tell), never a branch.
  assert.doesNotMatch(fn, /if \(prev\.readable|prev\.readable [!=]== (false|null) \)? ?\{|prev\.readable === false \|\|/, "nothing branches on readable");
  assert.match(fn, /const note = prev\.readable === false \? SESSION_WORDS\.gone\(a\.name\) : "";/, "readable only words the note: gone, never can't tell");
  assert.match(fn, /data-earlier-toggle aria-expanded=\$\{open \? "true" : "false"\} aria-label=\$\{open \? SESSION_WORDS\.hideEarlier : SESSION_WORDS\.showEarlier\} @click=\$\{toggle\}/, "Show is always drawn, named for what it shows");
  const page = fs.readFileSync(new URL("../web/places/agents/agent-page.mjs", import.meta.url), "utf8");
  assert.match(page, /<b id="awq">\$\{ask === "restart" \|\| ask === "fresh" \? RWORDS\.restartTitle\(a\.name\)/, "the fresh confirm's title is 'Restart <agent>?', not hasWork's '… give its work to ?'");
});

test("Restart's line when Core resumed a different conversation", () => {
  assert.equal(restartSaid("lead", { ok: true, state: "resumed", resumedOther: true }), "lead restarted in an older conversation, not the one it was just in.");
  assert.equal(restartSaid("lead", { ok: true, state: "resumed", resumed: true }), "lead is back in the same conversation.");
});

test("Core's recap for a fresh session is OpenRig's notice, never the person's bubble (Codex)", async () => {
  const { plumbingOf } = await import("../server/host.mjs");
  const { isOpenRigNotice } = await import("../web/places/agents/index.mjs");
  // The real shape (trimmed): the header, then the predecessor's replayed exchanges, Codex's environment block among them.
  const recap = "=== OpenRig: new session, with a recap of the earlier one ===\nSeat: work-lead@team2\nThis is a new session, started fresh on request. You don't have the earlier conversation's context.\n--- Predecessor recap (replayed from record, not the live terminal) ---\nuser: <environment_context>\n<current_date>2026-12-05</current_date>\n</environment_context>\nuser: CDX-1: Decision for parse.py: keep empty items\nassistant: parse('a,,b') should return ['a', '', 'b']";
  const p = plumbingOf(recap);
  assert.deepEqual(p, { notice: { sender: "OpenRig", summary: "OpenRig: new session, with a recap of the earlier one" } });
  // A Claude predecessor's replay can carry harness tags; still the notice (checked before tag stripping).
  assert.equal(plumbingOf(recap + "\nuser: <local-command-stdout>ok</local-command-stdout>")?.notice?.sender, "OpenRig");
  assert.equal(isOpenRigNotice({ from: "other", sender: "OpenRig", text: p.notice.summary }), true, "folds with OpenRig's other launch notices");
  assert.equal(plumbingOf("Please summarize: === OpenRig: new session, with a recap of the earlier one ==="), null, "only at the start: a person quoting it stays theirs");
});

test("an unattributed line from the person reads 'To <agent>', never 'You' (a paired agent's earlier lines had no label)", async () => {
  const { chatLabel } = await import("../web/places/agents/index.mjs");
  assert.equal(chatLabel({ from: "me", text: "x" }, "work-builder", "To work-builder"), "To work-builder", "an unattributed line is never 'You'");
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(src, /chatLabel\(m, a\.name, `To \$\{a\.name\}`\)/, "the Conversation's own label, which every agent's page now uses");
});
