// A Needs you card read in its parts (read the core quickly, get to the decision, open the background only when needed).
import test from "node:test";
import assert from "node:assert/strict";
import needs from "../web/places/needs/index.mjs";
import { cardParts, outcomesOf, resultsByOption, splitCard } from "../web/places/needs/card-parts.mjs";
import { fakeEl } from "./browser/tpl-string.mjs";

const CARD = [
  "**The problem:** The bakery's fridge sensor can't be read by agents over the network.",
  "",
  "**Question:** Next time you're at the shop, would you check two things?",
  "",
  "1. Open the sensor's small display.",
  "2. Is \"Allow remote readings\" on?",
  "",
  "**Why it's your call:** step 2 needs your admin password.",
  "",
  "**The facts:** the setting may help; nothing has been changed yet.",
  "",
  "**What each answer leads to:**",
  "",
  "- I'll check at my next visit (recommended): admin-b works out the cause.",
  "- Leave it for now: nothing breaks; the fridge is cold again.",
  "",
  "**Asker and owner:** admin-b@ops.",
].join("\n");
const OPTS = [{ id: "check", label: "I'll check at my next visit", recommended: true }, { id: "leave", label: "Leave it for now" }];

test("a card written in the skill's parts splits into what's read open, each answer's result, and the folded background", () => {
  assert.deepEqual(cardParts(CARD)?.map((p) => p.key), ["problem", "question", "why", "facts", "outcomes", "asker"]);
  const sp = splitCard(CARD, OPTS);
  assert.match(sp.main, /^\*\*The problem:\*\*[\s\S]*\*\*Question:\*\*[\s\S]*2\. Is/, "problem and question, with the question's steps, read open in the order written");
  assert.doesNotMatch(sp.main, /What each answer|Why it's your call|The facts|Asker/);
  assert.deepEqual([...(sp.results ?? [])], [["check", "Admin-b works out the cause."], ["leave", "Nothing breaks; the fridge is cold again."]]);
  assert.match(sp.background, /^\*\*Why it's your call:\*\*[\s\S]*\*\*The facts:\*\*[\s\S]*\*\*Asker and owner:\*\*/);
  assert.deepEqual(sp.folded, ["why it's your call", "the facts", "who asked"]);
});

test("a result list that doesn't name every option is read where it was written, whole: nothing is guessed", () => {
  const sp = splitCard(CARD.replace("- I'll check at my next visit (recommended): admin-b works out the cause.\n", "").replace("Leave it for now:", "Tell us what you saw:"), OPTS);
  assert.equal(sp.results, null);
  assert.match(sp.main, /\*\*What each answer leads to:\*\*[\s\S]*Tell us what you saw/);
  assert.equal(resultsByOption(OPTS, [{ answer: "Leave it for now", result: "a" }, { answer: "Leave it", result: "b" }]), null, "two results for one option: none placed");
  const three = [{ id: "yes", label: "Yes, permit + tax service" }, { id: "hand", label: "Permit, rates by hand" }, { id: "no", label: "Not now" }];
  assert.deepEqual([...(resultsByOption(three, [{ answer: "Yes", result: "a" }, { answer: "Register, no tax service", result: "b" }, { answer: "Not now", result: "c" }]) ?? [])],
    [["yes", "a"], ["hand", "b"], ["no", "c"]], "a shortened name places by its words, a reworded one by its place in the same order");
  assert.equal(resultsByOption(three, [{ answer: "Not now", result: "c" }, { answer: "Something", result: "b" }, { answer: "Yes", result: "a" }]), null, "out of order: nothing placed by place");
  assert.deepEqual(outcomesOf("**What each answer leads to:**\n\nApprove: it posts.\n2. **Hold**: nothing posts."), [{ answer: "Approve", result: "It posts." }, { answer: "Hold", result: "Nothing posts." }]);
});

test("text not written in parts is read whole; a bold word inside a sentence or code isn't a part", () => {
  assert.equal(cardParts("Please choose **A4** or Letter."), null);
  assert.equal(cardParts("**The problem:** only one part here."), null, "one label isn't a card in parts");
  assert.equal(cardParts("Note: one.\nAlso: two."), null, "an ordinary plain label stays text");
  assert.deepEqual(cardParts("**The problem:** x\n\n**Question:** y\n\nAsker and owner: admin-b@ops.")?.map((p) => p.key), ["problem", "question", "asker"], "a known label written plain is a part");
  assert.equal(cardParts("```\n**The problem:** x\n**Question:** y\n```"), null, "labels inside code don't count");
  assert.deepEqual(splitCard("Just words.").main, "Just words.");
});

const signal = new AbortController().signal;
const withGlobals = async (fn) => {
  const before = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}) };
  globalThis.CSS = { escape: (s) => s };
  globalThis.location = { pathname: "/needs", search: "" };
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(before)) { if (v === undefined) delete globalThis[k]; else globalThis[k] = v; }
  }
};
const ask = (id, body, options = OPTS) => ({ id, title: `Item ${id}`, revision: "dr-1", layer: "current", body, assignee: { kind: "you", address: "maya@external" },
  from: { kind: "agent", name: "impl", address: "impl@team" }, ask: { intent: "decision", questions: [{ id: "q1", question: "Check it?", options }] } });
const needsCtx = (items, extra = { standing: true }) => ({
  api: async (url) => (url.startsWith("/api/studio/files/resolve") ? { ok: false } : { known: true, viewKey: "maya", items, counts: { current: items.length }, workstreams: [], unregistered: [], none: items.length, canWrite: true, canAnswer: true, ...extra }),
  href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} }, lead: "lead@team",
});
const el = () => fakeEl({ innerHTML: "", addEventListener() {}, contains: () => true, querySelector: () => null });

test("the open card: problem and question read open; each option carries its result; the background is one fold; nothing clipped", () => withGlobals(async () => {
  const item = ask("fridge", CARD), e = el();
  await needs.main(e, { layer: "current", stream: "all", open: item.id }, needsCtx([item]), signal);
  const h = e.innerHTML;
  assert.match(h, /<strong>The problem:<\/strong>/); assert.match(h, /<strong>Question:<\/strong>/);
  assert.match(h, /<b>Leave it for now<\/b>[\s\S]{0,200}<span class="opt-res" data-opt-result>Nothing breaks; the fridge is cold again\.<\/span>/, "the result under its option");
  assert.doesNotMatch(h, /What each answer leads to/, "placed under the options, so not read twice");
  assert.match(h, /<details class="nd-bg"[^>]*><summary data-bg="fridge">[\s\S]*Background <span[^>]*>· why it(?:'|&#39;)s your call, the facts, who asked<\/span><\/summary>/);
  assert.ok(h.indexOf("<strong>The facts:</strong>") > h.indexOf('<details class="nd-bg"'), "the facts are inside the fold");
  assert.doesNotMatch(h, /class="why clip"/); assert.doesNotMatch(h, /Show all/, "a card in parts reads short: no clip");
  assert.ok(h.indexOf('class="dsave"') < h.indexOf('data-decide="fridge"'), "what Decide saves sits above it");
  assert.match(h, /role="switch"[^>]*data-dkind="fridge"|data-dkind="fridge"[^>]*role="switch"/); assert.match(h, /Agents follow this from now on/);
  assert.match(h, /<span>Saves to Decisions as<\/span><span class="dq">“<span data-dshown="fridge"/); assert.doesNotMatch(h, /just this once/);
}));

// "Agents follow this from now on" only where something reads a standing decision (the items answer's `standing`: the decisions skill
// in Core's skill catalog). Elsewhere it would promise what never happens: no switch, and the answer still saves to Decisions, one-time.
test("with no reader of standing decisions on this machine, the card offers no 'Agents follow this from now on'", () => withGlobals(async () => {
  const item = ask("fridge", CARD), e = el();
  await needs.main(e, { layer: "current", stream: "all", open: item.id }, needsCtx([item], {}), signal);
  const h = e.innerHTML;
  assert.doesNotMatch(h, /data-dkind=|Agents follow this from now on|Applies to/, "no switch and no reach");
  assert.match(h, /<span>Saves to Decisions as<\/span>/, "the answer still saves, one-time");
}));

test("the switch starts off: the asking agent's 'Standing: yes' never turns it on; only the person does", async () => {
  const { decisionOf } = await import("../web/places/needs/index.mjs");
  const item = { ...ask("rule", CARD), ask: { ...ask("rule", CARD).ask, proposal: { title: "Fridge checks: weekly", kind: "standing" } } };
  assert.equal(decisionOf(item, new Map(), {})?.kind, "one-time", "an agent's proposal alone");
  assert.equal(decisionOf(item, new Map([["dkind:rule", "standing"]]), {})?.kind, "standing", "the person's switch");
});

test("a long card not written in parts is clipped at about ten lines, and the clipped text itself opens it (data-clip)", () => withGlobals(async () => {
  const item = ask("long", "Reasoning. ".repeat(200)), e = el();
  await needs.main(e, { layer: "current", stream: "all", open: item.id }, needsCtx([item]), signal);
  assert.match(e.innerHTML, /<div class="why clip" data-clip="long">/);
  const short = ask("mid", "Reasoning. ".repeat(100)), f = el();
  await needs.main(f, { layer: "current", stream: "all", open: short.id }, needsCtx([short]), signal);
  assert.doesNotMatch(f.innerHTML, /class="why clip"/, "1,100 characters read whole (it used to clip at 600)");
}));

// The card says what Decide saves: with no reach to name, the switch is off and disabled and a line says this answer only, and why.
test("a Standing card that can't name a reach says the answer is saved for this question only, with the switch off", () => withGlobals(async () => {
  const unread = { ok: true, names: {}, reaches: [], area: null, unread: true };
  const standing = (it) => ({ ...it, ask: { ...it.ask, proposal: { title: "Fridge checks", kind: "standing" } } });
  const cases = [
    [standing({ ...ask("noarea", CARD), from: { kind: "person", name: "Maya", address: "maya@external" } }), null, /Saved for this answer only: this question isn(?:'|&#39;)t tied to a project or mission/],
    [standing(ask("unread", CARD)), unread, /Saved for this answer only: where it would apply couldn(?:'|&#39;)t be read just now\./],
  ];
  for (const [item, names, words] of cases) {
    const base = needsCtx([item]), e = el();
    const ctx = { ...base, api: async (url) => (url.startsWith("/api/places/decisions/names") ? names : base.api(url)) };
    await needs.main(e, { layer: "current", stream: "all", open: item.id }, ctx, signal);
    for (let n = 0; n < 5 && !/data-donce/.test(e.innerHTML); n++) await new Promise((r) => setImmediate(r));
    const h = e.innerHTML;
    assert.match(h, words, item.id);
    assert.match(h, new RegExp(`<input type="checkbox" role="switch" data-dkind="${item.id}"[^>]*disabled`), `${item.id}: the switch can't be turned on`);
    assert.doesNotMatch(h, /data-dapplies/, `${item.id}: no Applies to line`);
  }
}));
