// After the Operator's first pass has read every session, Work said nothing about what it read. The library home now says it in one
// line: "From this computer: 48 Claude Code and 12 Codex sessions", from SOURCES.md's per-app
// Status line, which the intake writes. A zero part is left out; nothing is said while reading, before it starts, or when the per-app
// line isn't there. Invented values.
import test from "node:test";
import assert from "node:assert/strict";
import { sourcesStatus } from "../server/places/lib/planproof.mjs";
import { fromWords, fromTpl, LWORDS } from "../web/places/work/library.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

const md = (...lines) => `# Sources read\n\n## Status\n\n${lines.join("\n")}\nUpdated Dec 22, 2026, 18:00 UTC.\n`;

test("the per-app line: both apps' read counts, a missing Codex as 0, and nothing when it doesn't name both", () => {
  assert.deepEqual(sourcesStatus(md("60 of 60 sessions read; 4 skipped (OpenRig's own).", "Claude Code: 48 of 48 read. Codex: 12 of 12 read.")).apps, { claude: 48, codex: 12 });
  assert.deepEqual(sourcesStatus(md("48 of 48 sessions read; 0 skipped.", "Claude Code: 48 of 48 read. No Codex sessions found on this computer.")).apps, { claude: 48, codex: 0 });
  assert.equal(sourcesStatus(md("48 of 48 sessions read.")).apps, undefined, "an older Status with one line");
  // A person with Codex only. The intake always writes the Claude Code part (intake.mjs statusOf), so it reads 0.
  const cx = sourcesStatus(md("8 of 8 sessions read; 0 skipped.", "Claude Code: 0 of 0 read. Codex: 8 of 8 read."));
  assert.deepEqual(cx.apps, { claude: 0, codex: 8 }); assert.equal(fromWords(cx), "From this computer: 8 Codex sessions");
  assert.equal(sourcesStatus(md("1,204 of 1,204 sessions read.", "Claude Code: 1,200 of 1,200 read. Codex: 4 of 4 read.")).apps.claude, 1200);
});

test("the line once everything is read, and only then", () => {
  const done = sourcesStatus(md("60 of 60 sessions read; 4 skipped.", "Claude Code: 48 of 48 read. Codex: 12 of 12 read."));
  assert.equal(fromWords(done), "From this computer: 48 Claude Code and 12 Codex sessions");
  assert.equal(fromWords({ ...done, apps: { claude: 48, codex: 0 } }), "From this computer: 48 Claude Code sessions");
  assert.equal(fromWords({ ...done, apps: { claude: 0, codex: 1 } }), "From this computer: 1 Codex session");
  assert.equal(fromWords({ ...done, apps: { claude: 0, codex: 0 } }), "", "nothing read: no line");
  assert.equal(fromWords(sourcesStatus(md("12 of 60 sessions read.", "Claude Code: 10 of 48 read. Codex: 2 of 12 read."))), "", "still reading: the progress line says it");
  assert.equal(fromWords(sourcesStatus(md("Not started."))), "");
  assert.equal(fromWords(null), "");
  assert.match(toHtml(fromTpl(done)), /data-first-pass[^>]*>From this computer: 48 Claude Code and 12 Codex sessions</);
  assert.doesNotMatch(LWORDS.fromComputer(3, 4), /chats|reads your/i, "never 'reads your chats'");
});

const DONE = { read: 60, total: 60, reading: false, line: "60 of 60 sessions read.", apps: { claude: 48, codex: 12 } };
const chat = (address, reported, over = {}) => ({ address, name: null, app: "claude", chatUrl: null, reported, ...over });

test("the chats part: those that reported counted after the sessions; one that hasn't gets Ask it to report, copied, and its chat link", () => {
  const h = toHtml(fromTpl(DONE, [chat("a@chats@claude", true), chat("b@chats@chatgpt", true, { app: "chatgpt" }), chat("c@chats@claude", true),
    chat("trip@chats@claude", false, { name: "Trip planner", chatUrl: "https://claude.ai/chat/t" }), chat("bad@chats@claude", false, { chatUrl: "javascript:x" }), chat("x@chats@grok", null)]));
  assert.match(h, /data-first-pass[^>]*>From this computer: 48 Claude Code and 12 Codex sessions · 3 chats joined and reporting</);
  assert.match(h, /data-chat="trip@chats@claude">No report from Trip planner in the last 30 days\. <button[^>]*data-copy="Report what you've been working on\."[^>]*data-ask-report>Ask it to report<\/button> <a class="or-link" href="https:\/\/claude\.ai\/chat\/t"/);
  assert.doesNotMatch(h, /x@chats@grok/, "a chat whose report couldn't be read is neither counted nor asked");
  // No chat reported yet: the sessions alone, and the asks.
  const none = toHtml(fromTpl(DONE, [chat("trip@chats@claude", false)]));
  assert.match(none, />From this computer: 48 Claude Code and 12 Codex sessions</); assert.match(none, />No report from trip in the last 30 days\./);
  assert.equal(toHtml(fromTpl({ ...DONE, reading: true }, [chat("a@chats@claude", true)])), "", "not while the first pass reads");
  assert.equal(LWORDS.chatsReporting(1), "1 chat joined and reporting");
});

test("a chat link that isn't https (or claude:) is never drawn as a link", () => {
  const h = toHtml(fromTpl(DONE, [chat("bad@chats@claude", false, { chatUrl: "javascript:alert(1)" })]));
  assert.doesNotMatch(h, /javascript:/); assert.match(h, />No report from bad in the last 30 days\. <button/);
});

import { libraryHome, freshChats } from "../web/places/work/library.mjs";
test("a chats answer that lands after the person opened another page draws nothing; on the same page it redraws once", async () => {
  const plan = { ok: true, library: { status: DONE }, missions: [{ id: "trip", title: "Trip" }] };
  const run = async (abortFirst, project) => {
    let answer; const draws = [], el = {}, ctx = { href: () => "/x", api: () => new Promise((r) => { answer = r; }) };
    const c = new AbortController();
    libraryHome(el, { project }, { items: [] }, plan, ctx, (_el, t) => draws.push(t), c.signal);
    if (abortFirst) c.abort();
    answer({ ok: true, chats: [chat("a@chats@claude", true)] }); await new Promise((r) => setTimeout(r, 10));
    return draws.length;
  };
  assert.equal(await run(true, "lib-a"), 1, "aborted: only the first draw");
  assert.equal(await run(false, "lib-b"), 2, "still shown: the first draw and one with the chats");
});

// A chats read is shown for a minute. Past that, or after a failed refresh, the line says nothing of chats (unknown) instead of an old
// answer as if current; a later good read draws it again.
test("the chats line: a good read shows, an expired one doesn't, a failed refresh never brings the old one back, and recovery redraws", async (t) => {
  assert.equal(freshChats({ at: 1000, chats: [] }, 1000 + 59_999)?.length, 0); assert.equal(freshChats({ at: 1000, chats: [] }, 1000 + 60_000), null);
  assert.equal(freshChats({ at: 0, chats: [chat("a@chats@claude", true)] }, 5), null, "a read with no time is never fresh");
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const plan = { ok: true, library: { status: DONE }, missions: [{ id: "trip", title: "Trip" }] };
  const quiet = [chat("trip@chats@claude", false, { name: "Trip planner" })];
  const open = () => { let answer; const draws = [], ctx = { href: () => "/x", api: () => new Promise((r) => { answer = r; }) };
    libraryHome({}, { project: "lib-n2" }, { items: [] }, plan, ctx, (_el, tpl) => draws.push(toHtml(tpl)), new AbortController().signal);
    return { draws, answer: async (a) => { answer(a); await new Promise((r) => setImmediate(r)); } }; };
  const said = (h) => /data-chat="trip@chats@claude"/.test(h);
  // Success: the first draw knows nothing yet; the answer redraws with the chat.
  let v = open(); assert.equal(said(v.draws[0]), false); await v.answer({ ok: true, chats: quiet }); assert.equal(said(v.draws.at(-1)), true, "a good read shows");
  // Expiry: a minute on, the page draws without it while a fresh read is asked for.
  t.mock.timers.tick(60_001); v = open(); assert.equal(said(v.draws[0]), false, "an expired read is not shown as current");
  // Failure: no redraw, and the next visit still has nothing old to show.
  await v.answer({ ok: false }); assert.equal(v.draws.length, 1, "a failed read draws nothing");
  v = open(); assert.equal(said(v.draws[0]), false, "a failed refresh never brings the old answer back");
  // Recovery: the next good read draws the line again.
  await v.answer({ ok: true, chats: quiet }); assert.equal(said(v.draws.at(-1)), true, "recovered");
});

// On a real Studio the page's ctx.api is the shell's shared cache (web/shell/cache.mjs), which answers a
// render's first read of a URL with the last good answer and never lets a failure replace it. Through it, a failed refresh came back as
// the old chats, stamped as a new good read. The chats read goes past the cache (fresh), so a failure says nothing of chats.
test("through the shell's shared cache, a failed chats refresh never shows the old chats as current", async (t) => {
  const { swrCache } = await import("../web/shell/cache.mjs");
  t.mock.timers.enable({ apis: ["Date"], now: 2_000_000 });
  const plan = { ok: true, library: { status: DONE }, missions: [{ id: "trip", title: "Trip" }] };
  let hostUp = true;
  const host = async (path) => (path === "/api/places/work/chats" ? (hostUp ? { ok: true, chats: [chat("trip@chats@claude", false, { name: "Trip planner" })] } : { ok: false }) : { ok: false });
  const cache = swrCache(host, { now: () => Date.now() });
  const said = (h) => /data-chat="trip@chats@claude"/.test(h);
  const visit = async () => { const draws = [], ctx = { href: () => "/x", api: cache.reader() };
    libraryHome({}, { project: "lib-swr" }, { items: [] }, plan, ctx, (_el, tpl) => draws.push(toHtml(tpl)), new AbortController().signal);
    await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r)); return draws; };
  assert.equal(said((await visit()).at(-1)), true, "a good read shows");
  hostUp = false; t.mock.timers.tick(60_001);
  const after = await visit();
  assert.equal(after.some(said), false, "the cache's old answer is never drawn as the chats after a failed refresh");
  hostUp = true;
  assert.equal(said((await visit()).at(-1)), true, "a good read draws it again");
});

// The shared chats read is one per library; a view that opens while it's in flight redraws when it lands, as the first view would have
// (that one was left), and a view the person has left never redraws.
test("libraryHome: a view opened while the chats read is in flight redraws when it lands; a left one doesn't", async () => {
  const { libraryHome } = await import("../web/places/work/library.mjs");
  let release; const pending = new Promise((r) => { release = r; });
  const ctx = { api: (p) => (p === "/api/places/work/chats" ? pending : null), href: () => "/x" };
  const status = { reading: false, apps: { claude: 3, codex: 0 } };
  const plan = { title: "Bench", library: { status }, missions: [{ id: "m1", title: "One", slices: [] }] };
  const first = new AbortController(), second = new AbortController();
  const draws = { a: 0, b: 0 };
  libraryHome({}, { project: "lib-race" }, {}, plan, ctx, () => { draws.a++; }, first.signal);
  first.abort();
  libraryHome({}, { project: "lib-race" }, {}, plan, ctx, () => { draws.b++; }, second.signal);
  const before = { ...draws };
  release({ ok: true, chats: [{ address: "c@chats@claude", name: "Trip planner", reported: true }] });
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual([draws.a - before.a, draws.b - before.b], [0, 1], "only the view still shown redraws");
});

// With every mission ended, the first pass's summary (what it read, the chats that report, Ask it to report) still shows above the empty
// state, never only "No missions yet".
test("libraryHome: the first pass's summary shows even when every mission has ended", async () => {
  const { libraryHome } = await import("../web/places/work/library.mjs");
  const { toHtml } = await import("./browser/tpl-string.mjs");
  const status = { reading: false, apps: { claude: 3, codex: 0 } };
  let out = "";
  libraryHome({}, { project: "lib-ended" }, {}, { title: "Bench", library: { status }, missions: [{ id: "m1", title: "Old", ended: true, slices: [] }] }, { href: () => "/x" }, (_e, t) => { out = toHtml(t); }, null);
  assert.match(out, /data-first-pass/, "the summary");
  assert.match(out, /lib-first/, "and the empty state's own line");
});
