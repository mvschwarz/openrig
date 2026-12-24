// Three Studio words.
// - The prompt card names what it asks ("dev-review asks to run: <command>") when Core read the command off a Codex approval
//   (node.agentActivity). A Claude prompt is read from its hooks, which carry no command: it keeps the general line.
// - Its "Since" date is day first ("8 Dec, 5:30 AM"), never "Dec 8".
// - Work's progress for an update to you reads "For you · FYI", never "Waiting to start".
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { promptCommandOf, promptProgramOf } from "../server/places/lib/prompt-command.mjs";
import { aboutOf } from "../server/host.mjs";
import { agentOf } from "../server/places/machines.mjs";
import { conditionsOf } from "../server/places/recovery.mjs";
import { sinceClock } from "../web/shell/times.mjs";
import { progressOf } from "../web/places/work/list.mjs";
import needsPlace from "../web/places/needs/index.mjs";
import { fakeEl } from "./browser/tpl-string.mjs";

const CODEX = { state: "needs_input", reason: "permission_prompt", evidenceSource: "pane_heuristic", evidence: "Would you like to run the following command? $ playwright cli -s=bicycle-review open" };
const node = (seat, act, over = {}) => ({ canonicalSessionName: seat, runtime: "codex", sessionStatus: "running", lastActivityAt: "2026-12-08T05:30:00.000Z",
  activityState: { display: "needs-input", needsInput: { count: 1, reason: "permission_prompt" } }, agentActivity: act, ...over });

test("the command: Codex's approval line gives it; Claude's hook reading, another reason, or nothing gives none", () => {
  assert.equal(promptCommandOf(node("dev-review@starter", CODEX)), "playwright cli -s=bicycle-review open");
  assert.equal(promptCommandOf(node("x@y", { ...CODEX, evidence: "Would you like to run the following command?\n$ curl -sI https://example.com\nmore" })), "curl -sI https://example.com", "first line only");
  assert.equal(promptCommandOf(node("x@y", { ...CODEX, evidence: `Would you like to run the following command? $ ${"a".repeat(400)}` }))?.length, 300);
  assert.equal(promptCommandOf(node("x@y", { state: "needs_input", reason: "permission_prompt", evidenceSource: "runtime_hook", evidence: "Bash" })), null, "Claude: the tool's name only");
  assert.equal(promptCommandOf(node("x@y", { ...CODEX, reason: "selection_prompt" })), null);
  assert.equal(promptCommandOf(node("x@y", { ...CODEX, evidence: "Would you like to run the following command? $ " })), null);
  assert.equal(promptCommandOf({}), null);
  assert.equal(promptCommandOf(node("x@y", { ...CODEX, state: "idle" })), null, "a left-over reading names nothing");
});

test("the prompt card: '<agent> asks to run:' with the command, here and on another machine; the general line without one", async () => {
  const home = { id: "dev-review@starter", name: "dev-review", state: "running", capabilities: { terminal: true }, about: aboutOf(node("dev-review@starter", CODEX)) };
  const [c] = await conditionsOf({ here: { name: "Bench", agents: [home] } });
  assert.equal(c.title, "dev-review asks to run:"); assert.equal(c.command, "playwright cli -s=bicycle-review open");
  const far = await conditionsOf({ here: { name: "Bench", agents: [] }, machines: [{ id: "mss2", name: "Research", agents: [agentOf(node("dev-review@starter", CODEX), "mss2")] }] });
  assert.equal(far[0].command, "playwright cli -s=bicycle-review open");
  const claude = { ...home, about: aboutOf(node("dev-review@starter", { state: "needs_input", reason: "permission_prompt", evidenceSource: "runtime_hook", evidence: "Bash" }, { runtime: "claude-code" })) };
  const [g] = await conditionsOf({ here: { name: "Bench", agents: [claude] } });
  assert.equal(g.title, "dev-review is waiting at a prompt in its terminal"); assert.equal(g.command, undefined);
});

test("Since is day first, and the card draws the command as code", async () => {
  const now = new Date(2026, 11, 9, 12, 0);
  const at = new Date(2026, 11, 8, 5, 30).toISOString();
  assert.match(sinceClock(at, now), /^yesterday, 5:30\sAM$/);
  assert.match(sinceClock(new Date(2026, 11, 6, 5, 30).toISOString(), now), /^6 Dec, 5:30\sAM$/);
  assert.match(sinceClock(new Date(2026, 11, 9, 5, 30).toISOString(), now), /^5:30\sAM today$/);
  assert.equal(sinceClock("x", now), "");
  const AGO = new Date(); AGO.setDate(AGO.getDate() - 10); AGO.setHours(5, 30, 0, 0);
  const card = { id: "recovery:prompt:here:dev-review@starter", recovery: true, kind: "prompt", layer: "current", where: "Bench", title: "dev-review asks to run:", command: "curl -sI https://example.com",
    at: AGO.toISOString(), action: { label: "Answer in its terminal →", href: "/agents/dev-review%40starter?tab=term", external: false }, note: "" };
  const prev = globalThis.document; globalThis.document = /** @type {any} */ ({ querySelector: () => ({}) });
  let h = "";
  try {
    const el = fakeEl({ innerHTML: "", addEventListener() {} });
    await needsPlace.main(el, { stream: "all", layer: "current" }, { api: async () => ({ known: true, viewKey: "p-1", items: [card], counts: { current: 1 }, workstreams: [], canWrite: true }),
      store: { get: (/** @type {any} */ _k, /** @type {any} */ f) => f }, href: () => "/", badge() {} }, new AbortController().signal);
    h = el.innerHTML.replace(/\s/g, " ");
  } finally { globalThis.document = prev; }
  assert.match(h, /dev-review asks to run: <code>curl -sI https:\/\/example\.com<\/code>/);
  assert.ok(h.includes(`Since ${AGO.getDate()} ${AGO.toLocaleDateString("en-GB", { month: "short" })}`), "day first");
  assert.match(h, /Since \d{1,2} \w{3}( \d{4})?, 5:30 AM/);
  assert.doesNotMatch(h, /Since Dec/);
});

test("Work: an update to you reads For you · FYI in its progress, never Waiting to start", () => {
  const p = progressOf({ open: true, state: "pending", fyi: true, stateWords: "For you · FYI", assignee: { kind: "you" } });
  assert.equal(p.words, "For you · FYI"); assert.equal(p.tone, "");
  assert.equal(progressOf({ open: true, state: "pending", stateWords: "Waiting to start", assignee: { kind: "agent" } }).words, "Waiting to start", "work itself unchanged");
});

// Core's contract: a Claude prompt carries only a constant descriptor. "dev-build asks to run an
// `npm` command", never "asks to run `npm`"; "Bash: details withheld" keeps the general line.
const CLAUDE = (evidence) => ({ state: "needs_input", reason: "permission_prompt", evidenceSource: "runtime_hook", evidence });
test("a Claude prompt names its program only: 'asks to run an `npm` command'; details withheld keeps the general line", async () => {
  assert.equal(promptProgramOf(node("dev-build@starter", CLAUDE("Bash: npm [arguments hidden]"))), "npm");
  assert.equal(promptProgramOf(node("x@y", CLAUDE("Bash: details withheld"))), null);
  assert.equal(promptProgramOf(node("x@y", CLAUDE("Bash"))), null);
  assert.equal(promptProgramOf(node("x@y", { ...CLAUDE("Bash: npm [arguments hidden]"), state: "idle" })), null);
  assert.equal(promptCommandOf(node("x@y", CLAUDE("Bash: npm [arguments hidden]"))), null, "never read as a Codex command");
  const card = async (ev) => (await conditionsOf({ here: { name: "Bench", agents: [{ id: "dev-build@starter", name: "dev-build", state: "running", capabilities: { terminal: true },
    about: aboutOf(node("dev-build@starter", CLAUDE(ev), { runtime: "claude-code" })) }] } }))[0];
  const npm = await card("Bash: npm [arguments hidden]");
  assert.equal(npm.title, "dev-build asks to run an"); assert.equal(npm.program, "npm"); assert.equal(npm.command, undefined);
  assert.equal((await card("Bash: git [arguments hidden]")).title, "dev-build asks to run a");
  assert.equal((await card("Bash: echo [arguments hidden]")).title, "dev-build asks to run an");
  const plain = await card("Bash: details withheld");
  assert.equal(plain.title, "dev-build is waiting at a prompt in its terminal"); assert.equal(plain.program, undefined);
  const prev = globalThis.document; globalThis.document = /** @type {any} */ ({ querySelector: () => ({}) });
  try {
    const el = fakeEl({ innerHTML: "", addEventListener() {} });
    await needsPlace.main(el, { stream: "all", layer: "current" }, { api: async () => ({ known: true, viewKey: "p-1", items: [{ ...npm, recovery: true, layer: "current" }], counts: { current: 1 }, workstreams: [], canWrite: true }),
      store: { get: (/** @type {any} */ _k, /** @type {any} */ f) => f }, href: () => "/", badge() {} }, new AbortController().signal);
    assert.match(el.innerHTML.replace(/\s/g, " "), /dev-build asks to run an <code>npm<\/code> command/);
  } finally { globalThis.document = prev; }
});

test("Needs you's answered cards are History's: no Answered rows under Current; the one line after an answer has its own block", () => {
  const css = fs.readFileSync(new URL("../web/places/needs/needs.css", import.meta.url), "utf8");
  assert.doesNotMatch(css, /\.nd-arow|\.nd-answered|\.nd-tiles|\.nd-goref/, "no styles left for parts that are gone");
  assert.match(css, /\.nd-done\[data-answered-line\]\{display:flex;flex-direction:column/, "the receipt stacks; the Declined and Saved lines read as one line");
});
