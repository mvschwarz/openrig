// A Needs you card used to read "from conversation-1a2b3c4d5e6f" and its receipt "Sent to
// conversation-1a2b3c4d5e6f." (the person's own conversation's issued id), showed a raw "(Permission item: Permission: dev-review@starter
// asks to Bash: …)" line, and put "(not available)" after a scratch path. The words now: "from your conversation with <agent>";
// "<agent> asks to run: <command>" with the command in code style; a missing value is left out, never "(not available)" after a path.
import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import needs from "../web/places/needs/index.mjs";
import { whoWords } from "../web/places/work/view.mjs";
import { toItem } from "../server/places/lib/items.mjs";
import { fakeEl } from "./browser/tpl-string.mjs";
import { answerTiming as decideTiming } from "../web/places/needs/index.mjs";
// What Decide sends, not its hold (needs-quick-hold.test.mjs): here it sends at once.
decideTiming.decideHoldMs = 0;

let saved;
beforeEach(() => { saved = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}) }; globalThis.location = { pathname: "/needs", search: "" }; globalThis.CSS = { escape: (s) => s }; });
afterEach(() => { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v; });

const signal = new AbortController().signal;
const CONV = "conversation-1a2b3c4d5e6f@kernel";   // Core issuedReturnAddress: conversation-<12 hex>@kernel
const SCRATCH = "/tmp/example/scratchpad/edge.txt";
const who = { person: { entityId: "owner" }, agents: new Set(["dev-review@starter", "operator-agent@starter"]) };
// The relayed card as Core's queue holds it: the person's agent ran `rig queue create --return-route auto` with no identity of its own, so
// its issued address is the row's source (basis issued-actor), and Core tagged the row with the conversation's key.
const relayed = (tags = ["conversation-key:claude:1765156000:4242"]) => ({
  qitemId: "qitem-20261208011700-3f2a9c1d", sourceSession: CONV, destinationSession: "owner@external", state: "pending", tags,
  summary: "Reviewer asks: run wc.js --top 10 on a test file?", humanIntent: "decision", decisionRevision: "dr-1",
  humanQuestions: [{ id: "q1", question: "Allow the reviewer to run this once?", options: [{ id: "allow", label: "Allow once", recommended: true }, { id: "deny", label: "Deny" }] }],
  body: ["The reviewer (dev-review@starter) is waiting at a Claude Code permission prompt. It wants to run this command to try the new --top option on a test file in its scratch folder:",
    "", `node wc.js --top 10 ${SCRATCH}`, "", "My recommendation: allow once. Your answer covers only this command.", "",
    `(Permission item: Permission: dev-review@starter asks to Bash: node wc.js --top 10 ${SCRATCH})`].join("\n"),
  tsCreated: "2026-12-08T01:17:00.000Z", tsUpdated: "2026-12-08T01:17:00.000Z",
});
// Core's own native permission ask to a chosen person (runner-permissions.ts submitNative).
const native = () => ({
  qitemId: "qitem-permission-native-3825f704", sourceSession: "dev-review@starter", destinationSession: "owner@external", state: "pending",
  tags: ["runner-permission", "permission-node:n1", "permission-generation:1", "permission-turn:t1", "permission-native-hook:claude", "permission-asked:chosen-person"],
  summary: `Permission: dev-review@starter asks to Bash: node wc.js --top 10 ${SCRATCH}`, humanIntent: "decision", decisionRevision: "dr-1",
  humanQuestions: [{ id: "permission", question: `Allow dev-review@starter to Bash: node wc.js --top 10 ${SCRATCH}?`, options: [{ id: "allow", label: "Allow once" }, { id: "deny", label: "Deny" }] }],
  body: "dev-review@starter's Claude Code is waiting at its own permission prompt for one tool call.", tsCreated: "2026-12-08T01:17:00.000Z",
});

test("a card from the person's own conversation names it, with its runtime when Core recorded one, never the issued id", () => {
  const claude = toItem(relayed(), { who });
  assert.deepEqual(claude.from, { kind: "conversation", address: CONV, runtime: "Claude Code" });
  assert.equal(whoWords(claude.from), "your conversation with Claude Code");
  assert.equal(whoWords(toItem(relayed(["conversation-key:codex:0f8fad5b-d9cb-469f-a165-70867728950e"]), { who }).from), "your conversation with Codex");
  assert.equal(whoWords(toItem(relayed([]), { who }).from), "your conversation", "no key: no runtime named, and no id either");
  assert.equal(whoWords(toItem({ ...relayed(), sourceSession: `${CONV}@other-host` }, { who }).from), "your conversation with Claude Code");
  assert.equal(toItem({ ...relayed(), sourceSession: "operator-agent@starter" }, { who }).from.kind, "agent", "a seat stays a seat");
});

test("a relayed permission line reads '<agent> asks to run:' with the command as code; Core's own ask is titled the same way", () => {
  const i = toItem(relayed(), { who });
  assert.doesNotMatch(i.body, /Permission item|Permission: /);
  assert.match(i.body, new RegExp(`^dev-review asks to run: \`node wc\\.js --top 10 ${SCRATCH.replace(/\./g, "\\.")}\`$`, "m"));
  const n = toItem(native(), { who });
  assert.equal(n.title, `dev-review asks to run: node wc.js --top 10 ${SCRATCH}`);
  assert.deepEqual(n.permission, { lead: "dev-review asks to run:", command: `node wc.js --top 10 ${SCRATCH}` });
  // Only Core's tagged ask is retitled; an agent's own summary that merely starts the same way keeps its words.
  assert.equal(toItem({ ...native(), tags: [] }, { who }).title, `Permission: dev-review@starter asks to Bash: node wc.js --top 10 ${SCRATCH}`);
});

const view = (viewKey, items) => ({ known: true, viewKey, items, counts: { current: items.length }, workstreams: [], unregistered: [], none: items.length, canWrite: true, canAnswer: true });
const ctxOf = (viewKey, items, answer = null) => ({
  api: async (u, o) => (o?.method === "POST" ? answer : String(u).startsWith("/api/studio/files/resolve") ? { ok: false } : view(viewKey, items)),
  href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} } });
const el = () => fakeEl({ innerHTML: "", listeners: {}, contains: () => true, querySelector: () => null, addEventListener(t, fn) { this.listeners[t] = fn; } });

test("the opened card says 'from your conversation with Claude Code', shows the command as code, and no '(not available)' after a path", async () => {
  const i = { ...toItem(relayed(), { who }), layer: "current" };
  const e = el();
  await needs.main(e, { layer: "current", stream: "all", open: i.id }, ctxOf("conv-card", [i]), signal);
  assert.match(e.innerHTML, /from your conversation with Claude Code/);
  assert.doesNotMatch(e.innerHTML, /conversation-1a2b3c4d5e6f/);
  assert.doesNotMatch(e.innerHTML, /not available/);
  assert.match(e.innerHTML, new RegExp(`dev-review asks to run: <code>node wc\\.js --top 10 ${SCRATCH.replace(/\./g, "\\.")}</code>`));
  assert.doesNotMatch(e.innerHTML, /Permission item/);
  assert.match(e.innerHTML, new RegExp(SCRATCH.replace(/\./g, "\\.")), "the path itself still shows");
});

test("Core's own permission card is headed '<agent> asks to run:' with the command in code style", async () => {
  const i = { ...toItem(native(), { who }), layer: "current" };
  const e = el();
  await needs.main(e, { layer: "current", stream: "all" }, ctxOf("native-card", [i]), signal);
  assert.match(e.innerHTML, new RegExp(`<span>dev-review asks to run: <code>node wc\\.js --top 10 ${SCRATCH.replace(/\./g, "\\.")}</code></span>`));
  assert.doesNotMatch(e.innerHTML, /Permission: dev-review@starter/);
});

test("the answer's receipt says 'Sent to your conversation with Claude Code.', never the issued id", async () => {
  const i = { ...toItem(relayed(), { who }), layer: "current" };
  const closed = { ...i, open: false, state: "done" };
  const e = el(), route = { layer: "current", stream: "all", open: i.id };
  // The server's answer response: sentTo is the item's source address (server/places/needs.mjs).
  const answer = { ok: true, outcome: "recorded", item: closed, sentTo: CONV };
  await needs.main(e, route, ctxOf("conv-receipt", [i], answer), signal);
  // Answered on the open card: its option, then Decide.
  await e.listeners.click({ target: { closest: () => ({ disabled: false, dataset: { opt: i.id, q: "q1", o: "allow" } }) } });
  await e.listeners.click({ target: { closest: () => ({ disabled: false, textContent: "", setAttribute() {}, dataset: { decide: i.id } }) } });
  await needs.main(e, route, ctxOf("conv-receipt", [], answer), signal);
  assert.match(e.innerHTML, /Sent to your conversation with Claude Code\./);
  assert.doesNotMatch(e.innerHTML, /conversation-1a2b3c4d5e6f/);
});

test("a file or fetch tool's card names its own verb, so several pending edits read apart by their file", () => {
  const card = (/** @type {string} */ summary) => toItem({ ...native(), summary }, { who }).permission;
  assert.deepEqual(card("Permission: dev-build@starter asks to Edit: pottery-site/index.html"), { lead: "dev-build asks to edit:", command: "pottery-site/index.html" });
  assert.deepEqual(card("Permission: dev-build@starter asks to Write: pottery-site/dates.json"), { lead: "dev-build asks to write:", command: "pottery-site/dates.json" });
  assert.equal(card("Permission: dev-build@starter asks to Read: ~/notes.md")?.lead, "dev-build asks to read:");
  assert.equal(card("Permission: dev-build@starter asks to WebFetch: https://example.com/a")?.lead, "dev-build asks to fetch:");
  assert.equal(card("Permission: dev-build@starter asks to Bash: npm test")?.lead, "dev-build asks to run:");
  assert.equal(card("Permission: dev-build@starter asks to Glob: **/*.md")?.lead, "dev-build asks to use Glob:", "any other tool: use <Tool>");
});
