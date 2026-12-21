// An agent's Conversation once stayed at "Loading the conversation…" with its record readable (the API answered 200 with 41
// messages). The thread waited to paint until every message's Markdown was rendered, a render waits on each link's check, and neither
// those checks nor the conversation read had a time limit. Now the thread paints at once (plain text until a message's Markdown is
// ready), a link check that doesn't answer leaves its link as plain text, and a read that doesn't answer is said as not read just now.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { markdown, RESOLVE_MS } from "../web/shell/markdown.mjs";
import { CONV_READ_MS, CONV_SLOW } from "../web/places/agents/index.mjs";

const hung = { href: (t) => (t.file ? `/files/${t.file.root}/${t.file.path}` : "#"), api: () => new Promise(() => {}) };
// Each render with a hung link check gets a deadline of its own: a render with no limit fails here at once, rather than holding the whole
// suite until its outer timeout.
const within2s = (p) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error("the render didn't finish within 2 s: its link check has no time limit")), 2000).unref())]);

test("a link check that never answers: the render finishes within its limit, and the link is plain text, never '(not available)'", async () => {
  assert.equal(RESOLVE_MS, 4000);
  const t0 = Date.now();
  const out = await within2s(markdown("Done: /home/ana/seed-labels/label.md and [the notes](/home/ana/notes.md).", { ctx: hung, pathLinks: true, breaks: true, resolveMs: 60 }));
  assert.ok(Date.now() - t0 < 1000, `finished in ${Date.now() - t0} ms`);
  assert.match(out, /Done: \/home\/ana\/seed-labels\/label\.md and the notes\./, "both as plain text");
  assert.doesNotMatch(out, /not available|not linked|lnkin/);
});

test("a check that answers in time still links as before", async () => {
  const ctx = { ...hung, api: async () => ({ ok: true, file: { root: "seed-labels", path: "label.md" } }) };
  const out = await markdown("Done: /home/ana/seed-labels/label.md", { ctx, pathLinks: true, resolveMs: 60 });
  assert.match(out, /<a class="lnkin" href="\/files\/seed-labels\/label\.md">\/home\/ana\/seed-labels\/label\.md<\/a>/);
});

const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
const draw = src.slice(src.indexOf("const draw = async ({ local = false } = {}) => {"), src.indexOf("// One send, from the box or from the bubble's 'Send again'"));

test("the thread paints without waiting on any message's Markdown, and redraws as each is ready", () => {
  assert.doesNotMatch(draw, /await markdown\(/, "draw never waits on a render");
  assert.match(draw, /fillMarkdown\(view\);/, "the renders start behind the paint (the whole thread drawn: pages read above the newest window, then it)");
  assert.match(draw, /, asks\?\.version \?\? 0, ready, workingSign\(/, "a newly rendered message (and the working sign) changes what's drawn, so the local redraw paints it");
  assert.match(src, /md\.get\(`\$\{m\.from\}\|\$\{m\.text\}`\) == null \? html`<span style="white-space:pre-wrap">\$\{m\.text\}<\/span>`/, "not rendered yet: the words as plain text");
  assert.match(src, /repaint \?\?= setTimeout\(\(\) => \{ repaint = null; if \(!signal\.aborted\) draw\(\{ local: true \}\); \}, 40\);/, "one redraw per burst of finished renders");
  assert.match(src, /\.catch\(\(\) => null\);\n {8}filling\.delete\(k\);/, "a render that fails stays plain text and isn't retried");
});

test("the conversation read has a time limit: one that never answers is said, and the next poll reads again", () => {
  assert.equal(CONV_READ_MS, 15_000);
  assert.equal(CONV_SLOW, "This machine took too long to answer.");
  assert.match(draw, /const r = local \? \{ messages: shown, canSend \} : await readConversation\(\);/);
  assert.match(src, /const \{ signal: within, late, done \} = limited\(signal, CONV_READ_MS\);/, "the read's limit");
  assert.match(src, /api\.read\(\{ signal: within \}\), late\]\);\n {4}return done\(\) \? \{ ok: false, why: CONV_SLOW \} : r;/, "the limit's own signal goes to the request");
});

// A limit that only stops waiting leaves the request open, and a hung server then fills the browser's few connections per
// host. The limit aborts the request's own signal.
test("a time limit cancels its request, and the page leaving cancels it too", async () => {
  const { limited } = await import("../web/shell/markdown.mjs");
  const a = limited(undefined, 30);
  assert.equal(a.signal.aborted, false);
  assert.equal(await a.late, a.SLOW); assert.equal(a.signal.aborted, true, "the limit aborts the request"); assert.equal(a.done(), true);
  const page = new AbortController(), b = limited(page.signal, 10_000);
  page.abort(); assert.equal(b.signal.aborted, true, "leaving the page aborts it too"); assert.equal(b.done(), false, "not counted as slow");
  let seen = null;
  const ctx = { ...hung, api: (_u, o) => { seen = o.signal; return new Promise(() => {}); } };
  await within2s(markdown("Done: /home/ana/x/label.md", { ctx, pathLinks: true, resolveMs: 30 }));
  assert.equal(seen?.aborted, true, "the link check's request was cancelled at its limit");
});

test("a timed-out link check isn't kept: a later render checks again", async () => {
  let calls = 0; const cache = new Map();
  const ctx = { ...hung, api: () => { calls++; return new Promise(() => {}); } };
  await within2s(markdown("See /home/ana/x/label.md", { ctx, pathLinks: true, resolveMs: 20, cache }));
  await within2s(markdown("See /home/ana/x/label.md", { ctx, pathLinks: true, resolveMs: 20, cache }));
  assert.equal(calls, 2);
});
