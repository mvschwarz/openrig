// A sleeping agent's words sent as a queue request (CodeRabbit on #5747): the request is never also expected as a chat copy, so a later
// identical message isn't held waiting on it; and the request's own time starts when it's filed, so one filed from a bubble hours old stays.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { _echoes, UNCONFIRMED_MAX_MS, echoArrived } from "../web/places/agents/index.mjs";

const drafts = () => { const m = new Map(); return { set: (/** @type {string} */ k, /** @type {any} */ v) => m.set(k, v), get: (/** @type {string} */ k) => m.get(k) }; };

test("a queue request keeps its exclusion from chat copies and its own filed time across a reload", () => {
  const filedAt = Date.now() - 1000, sentAt = Date.now() - (UNCONFIRMED_MAX_MS + 3_600_000);
  const q = { id: 1, text: "Are you there?", at: sentAt, before: 0, phase: "queued", durable: true, queue: true, wid: "0123456789abcdef01234567", line: "", noNativeCopy: true, queuedAt: filedAt };
  const d = drafts(); _echoes.keepEchoes(d, "lead", [q]);
  const [back] = _echoes.restoredEchoes(d.get("unconfirmed:lead"));
  assert.ok(back, "a request filed a second ago survives the reload, though its words were first sent over six hours ago");
  assert.equal(back.noNativeCopy, true, "still never a chat copy");
  assert.equal(back.queuedAt, filedAt);
  assert.equal(_echoes.unconfirmedAt(back), filedAt, "its age runs from when it was filed");
});

test("filing it retires its expected chat copy, so a later identical message counts its own arrival", () => {
  const w = { id: 1, text: "Are you there?", at: Date.now(), before: 0, phase: "failed", noWake: true, wid: "0123456789abcdef01234567", line: "" };
  const later = { id: 2, text: "Are you there?", at: Date.now(), before: 1, phase: "unconfirmed", durable: true };
  const echoes = [w, later];
  _echoes.retireEcho(echoes, w);
  assert.equal(w.noNativeCopy, true); assert.equal(later.before, 0, "the later send no longer counts the request as a chat copy");
  assert.equal(echoArrived([{ from: "me", text: "Are you there?" }], later), true, "its one recorded copy is its own");
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(src, /w\.busy = true; w\.queue = true; w\.filing = true; retireEcho\(state\.echoes, w\);/, "the Conversation retires it when it files the request");
  assert.match(src, /w\.queuedAt = Date\.now\(\);/, "and records when it was filed");
});


// CodeRabbit on #5747: a queue request on its way is kept as one that may be filed before the request goes, so a reload while it's on its
// way shows it waiting to be confirmed (the hand-off retires it), never the offer to file it again.
test("a queue request being filed is kept as maybe filed before it goes; a reload meanwhile never offers to file it again", () => {
  const w = { id: 1, text: "Are you there?", at: Date.now(), before: 0, phase: "failed", noWake: true, wid: "0123456789abcdef01234567", line: "About x\n\n", filing: true, queue: true };
  const d = drafts(); _echoes.keepEchoes(d, "lead", [w]);
  const [back] = _echoes.restoredEchoes(d.get("unconfirmed:lead"));
  assert.ok(back); assert.equal(back.phase, "unconfirmed"); assert.equal(back.noWake, undefined, "no queue-request offer after the reload");
  assert.equal(back.queue, true); assert.equal(back.wid, w.wid, "its own id, so its hand-off retires it"); assert.equal(back.line, "About x\n\n");
  // Refused in the end: no longer filing, it's kept as the refused message with its offer, as before.
  delete w.filing; delete w.queue; const d2 = drafts(); _echoes.keepEchoes(d2, "lead", [w]);
  const [refused] = _echoes.restoredEchoes(d2.get("unconfirmed:lead"));
  assert.equal(refused.phase, "failed"); assert.equal(refused.noWake, true);
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(src, /w\.busy = true; w\.queue = true; w\.filing = true; retireEcho\(state\.echoes, w\); keepUnconfirmed\(\);/, "kept before the request goes");
});

// CodeRabbit on #5747: a conversation opened with no agent page around it (the app drawer) follows the agent's state itself, so a sleeping
// agent that wakes while it's open shows its earlier sessions.
test("a conversation with no agent page around it (the app drawer) follows the agent's state itself", () => {
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(src, /if \(opts\.followState\) \{[^\n]*\n\s*nowLine\(document\.createElement\("span"\), a, ctx, until\.signal,/, "the conversation follows the state when asked");
  const apps = fs.readFileSync(new URL("../web/places/apps/index.mjs", import.meta.url), "utf8");
  assert.match(apps, /agents\.conversation\(box, v\.agent, \{\}, ctx, signal, \{ canSend: v\.canSend, followState: true \}\)/, "the drawer asks");
});
