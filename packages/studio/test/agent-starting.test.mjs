// A message sent while its agent is starting (right after a sign-in, its session can be up 40-60 s before the agent takes input) is kept
// and sent the moment the agent takes it, for up to three minutes; the page says the agent is starting meanwhile.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { waitsForUp, UP_WAIT_MS, UP_RETRY_MS, ECHO_WORDS, CONV_WHY } from "../web/places/agents/index.mjs";
import { stateOf } from "../web/places/agents/locations.mjs";
import { rowOf, stateLine } from "../web/places/agents/everything.mjs";

test("a refusal because the agent isn't up yet waits, within three minutes; any other refusal is Not sent as before", () => {
  const notUp = { ok: false, status: 409, why: "This agent isn't running. Its existing conversation is kept." };
  const runtime = { ok: false, status: 409, why: "The target runtime is not running. OpenRig returned HTTP 409 (conflict). Your text is kept." };
  const e = {}; const t0 = 1_000_000;
  assert.equal(waitsForUp(notUp, e, t0), true); assert.equal(e.upBy, t0 + UP_WAIT_MS, "the deadline is from the first refusal");
  assert.equal(waitsForUp(runtime, e, t0 + 60_000), true, "the runtime's own words count too");
  assert.equal(waitsForUp(notUp, e, t0 + UP_WAIT_MS), false, "three minutes on: the usual Not sent with Retry");
  assert.equal(waitsForUp({ ...notUp, waiting: true }, {}, t0), false, "waiting on a choice in its terminal: not this");
  assert.equal(waitsForUp({ ok: false, status: 409, why: "Sending to agents isn't turned on for this machine." }, {}, t0), false);
  assert.equal(waitsForUp({ ok: false, status: 503, why: "This agent isn't running." }, {}, t0), false, "only a 409 refusal");
  assert.equal(UP_RETRY_MS, 5_000); assert.equal(UP_WAIT_MS, 180_000);
  assert.equal(ECHO_WORDS.startingLine("Advisor"), "Advisor is starting. Your message goes as soon as it's up.");
  assert.equal(CONV_WHY.starting({ name: "Advisor" }), "Advisor is starting. Its conversation shows here as soon as it's up, usually within a minute.");
});

test("a starting agent reads Starting everywhere it's listed, never Offline or Idle", () => {
  const r = rowOf({ id: "advisor-lead@kernel", state: "starting", activity: "idle" }, { asks: new Map() });
  assert.equal(r.kind, "starting"); assert.equal(stateLine(r), "Starting");
  assert.equal(stateOf({ kind: "starting" }).words, "Starting");
});

test("the Conversation keeps a not-up send, says so on its bubble, and tries the same words again, never while another send is on its way", () => {
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  // The branch may settle other state first; what it must do is hold the words as waitUp.
  assert.match(src, /\} else if \(waitsForUp\(s, echo\)\) \{\n(?:\s+state\.[^\n]*\n)?\s+\/\/ Not up yet[^\n]*\n\s+echo\.phase = "waitUp";/);
  assert.match(src, /if \(state\.pending\) \{ setTimeout\(retryUp, 1000\); return; \}/);
  assert.ok(src.includes('if (state.echoes.find((x) => x.phase === "waitUp") !== echo) { setTimeout(retryUp, 1000); return; }'), "the oldest held message goes first");
  assert.match(src, /send\(echo\.text, false, echo\); \};\n\s+setTimeout\(retryUp, UP_RETRY_MS\);/);
  assert.match(src, /e\.phase === "waitUp" \? html`<span class="sub" role="status" data-pending-starting>\$\{ECHO_WORDS\.startingLine\(a\.name\)\}<\/span>`/);
});

// The host refuses a send to a starting agent ("isn't running yet", host.test), so both ways a person writes wait on it: the
// Conversation through waitsForUp (above), and the first-message box (firstSend, the path a brand-new lead's first question takes),
// which keeps the words in its box and sends the same words again until it's up; an edit ends the wait. A held message never says it may
// still be on its way (it was never sent).
test("the first-message box waits for a starting agent with its words kept, and the late line never shows on a held message", () => {
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  const first = src.slice(src.indexOf("export function firstSend("), src.indexOf("export async function conversation("));
  const wait = first.slice(first.indexOf("if (waitsForUp(s, held)) {"), first.indexOf("held = {};\n    if (s.ok === false) {"));
  assert.ok(wait.length > 0 && first.indexOf("if (waitsForUp(s, held)) {") < first.indexOf("if (s.ok === false) {"), "before the refusal line");
  assert.match(wait, /status\.textContent = ECHO_WORDS\.startingLine\(a\.name\);/);
  assert.match(wait, /setTimeout\(\(\) => \{ if \(!signal\.aborted && box\.value === words\) \{ btn\.disabled = false; form\.requestSubmit\(\); \} \}, UP_RETRY_MS\)/, "the same words, again");
  assert.match(wait, /box\.addEventListener\("input", \(\) => \{ clearTimeout\(timer\); held = \{\};/, "an edit ends the wait");
  assert.doesNotMatch(wait, /box\.value = ""|drafts\.set\(draftKey, ""\)/, "the words stay in the box and its kept draft");
  assert.match(src, /const isLate = \(e\) => e\.phase !== "waitUp" && Date\.now\(\) - e\.at >= lateMs;/);
  assert.doesNotMatch(src, /startingHold|holdWhileStarting/, "one rule, at the host");
});

test("a held message survives leaving the page as Not sent, with Retry: it was never sent", () => {
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  const keep = src.slice(src.indexOf("const keepUnconfirmed = () => {"), src.indexOf("drafts.set(unconfirmedKey, u.length ? u : \"\"); };"));
  assert.match(keep, /\|\| e\.phase === "waitUp"\)/, "kept");
  assert.match(keep, /phase === "waitUp" \? \{ text, at, before, phase: "failed", why: ECHO_WORDS\.heldWhy\(a\.name\) \}/, "as Not sent");
  assert.equal(ECHO_WORDS.heldWhy("Advisor"), "Advisor was still starting, so it wasn't sent.", "under the label 'Not sent.', before Retry");
});

test("back on a conversation after leaving it, a held message whose retry stopped is Not sent with Retry, never waiting with nothing behind it", () => {
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.ok(src.includes('if (state.echoes.some((e) => e.phase === "waitUp")) { for (const e of state.echoes) if (e.phase === "waitUp") { e.phase = "failed"; e.why = ECHO_WORDS.heldWhy(a.name); } keepUnconfirmed(); }'));
  // It runs on each conversation mount, after the kept words are read and before anything is drawn or sent.
  const mount = src.indexOf('if (state.echoes.some((e) => e.phase === "waitUp"))'), send = src.indexOf("const send = async (text, fromBox, again = null) => {");
  assert.ok(mount > src.indexOf("const keepUnconfirmed = () =>") && mount < send);
});

test("a new message while an older one is held waits behind it, so they go in the order written", () => {
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(src, /if \(!again && state\.echoes\.some\(\(e\) => e\.phase === "waitUp"\)\) \{\n[^\n]*phase: "waitUp" \};\n\s+state\.echoes\.push\(held\); keepUnconfirmed\(\); clearBox\(\); holdUp\(held\);/, "kept at once, so a reload keeps its words");
});

test("a 'still reading' answer to a re-read never blanks the roster already shown", () => {
  const src = fs.readFileSync(new URL("../web/places/agents/views.mjs", import.meta.url), "utf8");
  assert.ok(src.includes('if (r && typeof r === "object" && r.ok !== false && !(r.stillReading && d.roster?.agents?.length)) { d.roster = r; bumpAll(); } waitLead(d); }'));
});
