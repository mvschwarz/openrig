// The conversation answers at once, as well-known chat apps do:
// the message shows as Sending…, the box clears and stays usable, a refused message stays in the thread as Not sent. with Retry, and while
// the agent answers the thread ends with "<agent> is working…".
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { workingSign, WORKING_SIGN_MS, ECHO_WORDS, readLine } from "../web/places/agents/index.mjs";

const now = Date.parse("2026-12-10T01:00:00Z"), at = (ms) => new Date(now - ms).toISOString();
const a = (o = {}) => ({ id: "lead@team", name: "lead", state: "running", ...o });

test("the working sign: after the person's newest message, while the agent is working or the message is recent; never while offline, at a prompt, or with a send not through", () => {
  assert.equal(workingSign({ messages: [{ from: "agent", at: at(60_000) }, { from: "me", at: at(5_000) }], echoes: [], a: a(), now }), true, "just sent");
  assert.equal(workingSign({ messages: [{ from: "me", at: at(WORKING_SIGN_MS + 1000) }], echoes: [], a: a(), now }), false, "an old message, and no word it's working");
  assert.equal(workingSign({ messages: [{ from: "me", at: at(WORKING_SIGN_MS + 1000) }], echoes: [], a: a({ about: { activity: "working" } }), now }), true, "Studio reads it as working");
  assert.equal(workingSign({ messages: [{ from: "me", at: at(5_000) }, { from: "agent", at: at(1_000) }], echoes: [], a: a(), now }), false, "it answered (the agent's reply is from \"agent\", as server/host.mjs sends it)");
  assert.equal(workingSign({ messages: [{ from: "me", at: at(5_000) }, { from: "agent", at: at(1_000) }], echoes: [], a: a({ about: { activity: "working" } }), now }), false, "answered, even while Studio still reads it as working");
  assert.equal(workingSign({ messages: [{ from: "me", at: at(5_000) }, { from: "other", at: at(1_000) }], echoes: [], a: a(), now }), false, "a notice after it");
  assert.equal(workingSign({ messages: [{ from: "agent", at: new Date(now - 500).toISOString() }], echoes: [{ phase: "sent", at: now - 2000 }], a: a(), now }), false, "a reply after a bubble the record hasn't matched yet");
  assert.equal(workingSign({ messages: [], echoes: [{ phase: "sent", at: now - 2000 }], a: a(), now }), true, "a sent bubble the record doesn't have yet");
  for (const phase of ["sending", "failed", "unconfirmed"]) assert.equal(workingSign({ messages: [], echoes: [{ phase, at: now - 2000 }], a: a(), now }), false, phase);
  assert.equal(workingSign({ messages: [{ from: "me", at: at(5_000) }], echoes: [], a: a({ state: "offline" }), now }), false, "offline: the header says so");
  assert.equal(workingSign({ messages: [{ from: "me", at: at(5_000) }], echoes: [], a: a({ about: { activity: "needs-input" } }), now }), false, "at a prompt");
  assert.equal(ECHO_WORDS.working("lead"), "lead is working…");
});

test("the send clears the box with the bubble, keeps the box usable, and keeps a refused message in the thread with Retry", () => {
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  const send = src.slice(src.indexOf("const send = async (text, fromBox, again = null, /** @type {string | null} */ boxWas = null) => {"), src.indexOf("form.onsubmit = "));
  assert.match(send, /clearBox\(\);\n\s+if \(!signal\.aborted\) await draw\(\{ local: true \}\);   \/\/ the bubble shows now, before the send answers/, "the box clears with the bubble, before the send answers");
  assert.match(send, /else \{ echo\.phase = "failed"; echo\.why = `\$\{a\.name\} couldn't take your message\./, "a refusal keeps the bubble, marked failed");
  assert.match(src, /form\.text\.disabled = !canSend && !onlyRequest;\n\s+form\.querySelector\("button\[type=submit\]"\)\.disabled = \(!canSend && !onlyRequest\) \|\| state\.pending \|\| requestHeld\(\) \|\| savingPics;/, "the box stays usable while Send waits for the one in flight (and, as a request, where typing is off)");
  assert.match(src, /data-failed><span class="lab">\$\{chatLabel\(\{ from: "me", by: "you" \}, a\.name\)\} · \$\{ECHO_WORDS\.failed\}<\/span>[\s\S]*?data-resend=\$\{e\.id\}>\$\{canSend \? ECHO_WORDS\.retry : opts\.request \? ECHO_WORDS\.asRequest : ECHO_WORDS\.backToBox\}<\/button>/);
  assert.match(src, /if \(echo\?\.phase === "unconfirmed" \|\| echo\?\.phase === "failed"\) send\(echo\.text, false, echo\);/, "Retry sends that same message");
  assert.equal(ECHO_WORDS.failed, "Not sent."); assert.equal(ECHO_WORDS.retry, "Retry");
});

test("a conversation that can't be read still shows a message sent meanwhile, then Not sent with Retry (its words were lost)", () => {
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(src, /const unreadView = \(\) => render\(html`\$\{asleepNow\(\) \? html`<p class="muted small" data-conv-asleep>\$\{SLEEP_W\.historyLater\}<\/p>` : html`<p class="muted small" data-conv-unread>The conversation isn't available just now\.<\/p>`\}\$\{echoTpl\(\(\) => false\)\}`, cv\);/, "the unread line, with the bubbles under it");
  assert.match(src, /if \(local && previous === null\) \{ if \(unread\) unreadView\(\); else loadingView\(\); return; \}/, "the bubble shows at once even before any read, under the loading line");
  assert.match(src, /const thisDraw = local \? drawId : \+\+drawId;/, "a local repaint never makes the read on its way stale (CodeRabbit J228S)");
  assert.match(src, /if \(r\.ok === false\) \{ if \(previous === null && !opts\.seedHtml\) \{ unread = true; unreadView\(\); \} return; \}\n\s+unread = false;/, "after the refusal, the failed bubble with Retry");
  assert.match(src, /const echo = echoTpl\(isLate\);/, "one bubble template for both views");
});

test("a refused message is kept across a reload, Not sent with its reason; never while its Retry is on its way", () => {
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(src, /echoes\.filter\(\(e\) => \(e\.durable && e\.phase !== "sent"\) \|\| e\.phase === "failed"\)/, "kept: unconfirmed and refused");
  // A refused one keeps its phase and reason; a held one its id, code and line; a queue request its kind, id and line in every phase.
  const keep = src.slice(src.indexOf("const keepEchoes = "), src.indexOf('drafts.set("unconfirmed:" + key'));
  assert.ok(keep.includes("phase === \"failed\" ? { text, at, before, phase, why: why ?? \"\", about: ab ?? null, ...(heldId ? { heldId, line: line ?? \"\" } : {}), ...(noNativeCopy ? { noNativeCopy: true } : {}), ...(noWake ? { noWake: true, wid, line: line ?? \"\" } : {}), ...q }"), "a refused one: its reason, a held id, and a sleeping agent's queue request");
  assert.ok(keep.includes("phase === \"queued\" ? { text, at, before, phase, wid, ...q }"), "a queued request keeps its id");
  assert.ok(keep.includes("phase === \"held\" ? { text, at, before, phase, heldId: heldId ?? null, line: line ?? \"\", code: code ?? null, heldLine: heldLine ?? null, about: ab ?? null, ...(noNativeCopy ? { noNativeCopy: true } : {}) }"), "a held one keeps its id, code and line");
  assert.ok(keep.includes(": { text, at, before, ...q }; });"), "an unconfirmed one keeps a queue request's kind, id and line");
  assert.match(src, /e\.phase === "failed" \? \{ id: \+\+echoIds, text: e\.text, at: e\.at, before: e\.before, phase: "failed", why:/, "restored as Not sent, with Retry");
  assert.match(src, /const wasFailed = again\?\.phase === "failed";\n\s+Object\.assign\(echo, \{ at: Date\.now\(\), phase: "sending" \}\);[^\n]*\n[^\n]*\n\s+if \(wasFailed\) keepUnconfirmed\(\);/, "while its Retry is on its way it isn't kept");
});

// While a turn-on restarts Studio, the Advisor's conversation said "The conversation couldn't be read: This
// machine isn't answering." under the band. A read that never reached Studio says nothing here: the shell's one band says what's happening,
// and the thread stays as it was until Studio answers.
test("the read's line: nothing for a read that never reached Studio (the band speaks); Core's reason for any read it refused", () => {
  assert.equal(readLine({ ok: false, status: 0, why: "This machine isn't answering." }), "");
  assert.equal(readLine({ ok: false, status: 502, unreached: true, why: "This couldn't be loaded right now." }), "");
  assert.equal(readLine({ ok: false, status: 503, why: "Its session record is busy." }), "The conversation couldn't be read: Its session record is busy.");
  assert.equal(readLine({ messages: [], why: "Sending to agents isn't turned on for this machine." }), "Sending to agents isn't turned on for this machine.");
  assert.equal(readLine({ messages: [] }), "");
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(src, /: readLine\(r, api\.machineName, slowSince, Date\.now\(\)\), readStatus\);/);
});
