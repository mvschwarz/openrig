// What a person reads in Studio's lists: a conversation's issued address never shows as text (Home's Today,
// Work's Latest), a long title ends at a word (every list reads the server's one cut), and the viewer's own decisions say "you".
import test from "node:test";
import assert from "node:assert/strict";
import { cutWords } from "../server/places/lib/items.mjs";
import { latest as latestTpl } from "../web/places/work/latest.mjs";
import { todayTpl } from "../web/places/home/index.mjs";
import { WORDS } from "../web/places/work/decisions.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

const ctx = { href: (t) => (t.item ? `/work/item/${t.item}` : "/needs") };
const shown = (h) => h.replace(/<[^>]*>/g, "");   // the text a person reads, without attributes (the address stays on hover)
// Lines as Studio's Home and Work show them.
const CLOSED = "conversation-0a75170457e7@kernel closed: greet.sh now says Hello and Hola (Spanish): dev-review passed it; README nits unidentified";
const LONG = "Built greet.sh (prints Hello, world! or Hello, <name>!) and README.md in greetdemo; both run correctly. dev-review: no blocking findings, one README nit not identified by name, and nothing else to fix.";

test("a long title is cut at a word, never mid-word; a short one is whole; one long word is cut where it must be", () => {
  const t = cutWords(LONG, 160);
  assert.ok(t.endsWith("README nit not…"), t);
  assert.ok(Array.from(t).length <= 160);
  assert.equal(cutWords("Short and whole", 160), "Short and whole");
  assert.equal(cutWords("a".repeat(200), 160), "a".repeat(159) + "…");
  assert.equal(cutWords("Ends at a comma, " + "word ".repeat(40), 30), "Ends at a comma, word word…");
});

test("Work's Latest and Home's Today say 'your conversation', never its issued address", () => {
  const item = { id: "qitem-20261216010000-aaaaaaaa", title: CLOSED, state: "done", stateWords: "Done", open: false, updatedAt: new Date().toISOString(), assignee: { kind: "agent", name: "dev-build" } };
  for (const [where, h] of [["Latest", toHtml(latestTpl({ ok: true, items: [item] }, ctx))],
    ["Today", toHtml(todayTpl({ name: "G", lead: "", talk: "", apps: [], needs: 0, foot: "", ctx, done: [{ id: item.id, title: CLOSED }] }))]]) {
    assert.match(shown(h), /your conversation closed: greet\.sh/, where);
    assert.doesNotMatch(shown(h), /conversation-0a75170457e7@kernel/, `${where}: the address only on hover`);
  }
});

test("Decisions: the viewer's own decision reads 'you' everywhere it names the decider; anyone else's keeps its name", () => {
  const mine = { decidedBy: { name: "tenant3531", entityId: "tenant3531", you: true }, at: "2026-12-16T02:10:00Z", reason: "Spanish first", decision: "Spanish" };
  assert.match(WORDS.meta(mine), /^Decided by you/);
  assert.match(WORDS.origin({ ...mine, askedBy: "dev-build@greet" }), /decided by you/);
  assert.match(WORDS.said(mine), /^You: “Spanish first”/);
  assert.match(WORDS.changed(mine, { decision: "French" }), /^Changed by you/);
  const theirs = { ...mine, decidedBy: { name: "Ada", entityId: "ada" } };
  assert.match(WORDS.meta(theirs), /^Decided by Ada/); assert.match(WORDS.said(theirs), /^Ada:/);
  assert.doesNotMatch(WORDS.meta(mine), /tenant3531/);
});
