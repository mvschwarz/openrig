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
  assert.match(src, /w\.busy = true; w\.queue = true; retireEcho\(state\.echoes, w\);/, "the Conversation retires it when it files the request");
  assert.match(src, /w\.queuedAt = Date\.now\(\);/, "and records when it was filed");
});

