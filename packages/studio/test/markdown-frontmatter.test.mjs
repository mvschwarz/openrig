// A file's YAML front matter is a quiet metadata block, never a giant heading.
import test from "node:test";
import assert from "node:assert/strict";
import { markdown, frontMatter } from "../web/shell/markdown.mjs";

const ctx = { href: () => "#", api: async () => ({ ok: false }) };
const FILE = { root: "work", path: "missions/x/slices/02/SPEC.md" };
const SPEC = "---\nintent: Sam opens a shop page in Orders and understands what is on it.\n---\n\n# Orders part 2\n\nBody text.\n";

test("frontMatter splits a leading '---' block (or '...' close) from the body; anything else is all body", () => {
  assert.deepEqual(frontMatter(SPEC), { meta: "intent: Sam opens a shop page in Orders and understands what is on it.", body: "\n# Orders part 2\n\nBody text.\n" });
  assert.equal(frontMatter("---\na: 1\n...\nrest").meta, "a: 1");
  assert.equal(frontMatter("\uFEFF---\r\na: 1\r\n---\r\nrest").body, "rest");
  assert.deepEqual(frontMatter("# Title\n\n---\n\nafter a rule"), { meta: null, body: "# Title\n\n---\n\nafter a rule" }, "a horizontal rule later is not front matter");
  assert.equal(frontMatter("---\nno closing line").meta, null);
});

test("in a file, front matter renders as a quiet metadata block above the document, and the title stays the only heading", async () => {
  const html = await markdown(SPEC, { ctx, file: FILE });
  assert.match(html, /^<div class="markdown"><pre class="md-meta" aria-label="File details">intent: Sam opens a shop page in Orders and understands what is on it\.<\/pre>/);
  assert.equal((html.match(/<h[1-6]/g) ?? []).length, 1, "only '# Orders part 2' is a heading");
  assert.match(html, /<h1 id="orders-part-2">Orders part 2<\/h1>/);
  assert.doesNotMatch(html, /<h2[^>]*>intent:/, "never a setext heading");
  const escaped = await markdown("---\nnote: <b>x</b>\n---\nok", { ctx, file: FILE });
  assert.match(escaped, /<pre class="md-meta" aria-label="File details">note: &lt;b&gt;x&lt;\/b&gt;<\/pre>/, "escaped");
});

test("outside a file (a message, a note) a leading '---' is left to Markdown as before", async () => {
  const html = await markdown("---\nnot meta\n---\nhi", { ctx });
  assert.doesNotMatch(html, /md-meta/);
});

// A document's header block of "**Key:** value" lines ran together as one bold paragraph in Files: each keeps its own line, while ordinary
// prose keeps Markdown's paragraphs and code is left alone.
test("a run of '**Key:** value' lines keeps one line each where single breaks don't show; prose and code don't change", async () => {
  const doc = "# Plan\n\n**Status:** draft\n**Owner:** the design team\n**Updated**: 3 Dec\n\nThe first line of prose\nruns on into the second.\n\n```\n**Key:** a\n**Key:** b\n```\n";
  const html = await markdown(doc, { ctx, file: FILE });
  assert.match(html, /<p><strong>Status:<\/strong> draft<br><strong>Owner:<\/strong> the design team<br><strong>Updated<\/strong>: 3 Dec<\/p>/);
  assert.match(html, /<p>The first line of prose\nruns on into the second\.<\/p>/, "prose: one paragraph, as before");
  assert.match(html, /<pre><code>\*\*Key:\*\* a\n\*\*Key:\*\* b\n<\/code><\/pre>/, "code untouched");
  assert.match(await markdown("**Note:** just one line\nthat wraps on.", { ctx }), /<p><strong>Note:<\/strong> just one line\nthat wraps on\.<\/p>/, "a single key line before prose: unchanged");
  // With front matter and no file passed before, the whole header was one run; a file's front matter and key lines now both read apart.
  const both = await markdown("---\ntitle: Plan\n---\n**Status:** draft\n**Owner:** Sam\n", { ctx, file: FILE });
  assert.match(both, /md-meta[^>]*>title: Plan<\/pre><p><strong>Status:<\/strong> draft<br><strong>Owner:<\/strong> Sam<\/p>/);
});

test("key lines inside any fence stay as written: a four-backtick fence, a closer of another kind or shorter, an unclosed fence; one pass", async () => {
  const { keyLines } = await import("../web/shell/markdown.mjs");
  const keys = "**Key:** a\n**Key:** b";
  for (const doc of [`\`\`\`\`\n${keys}\n\`\`\`\n${keys}\n\`\`\`\`\n`, `~~~\n${keys}\n\`\`\`\n${keys}\n~~~\n`, `\`\`\`\`\n${keys}\n\`\`\`\n`, `\`\`\`\n${keys}\n`])
    assert.equal(keyLines(doc), doc, JSON.stringify(doc));
  // After a fence closes (same character, at least as long), key lines read apart again.
  assert.equal(keyLines(`\`\`\`\nx\n\`\`\`\`\n${keys}\n`), `\`\`\`\nx\n\`\`\`\`\n**Key:** a  \n**Key:** b\n`);
  // Many lines that look like fences are read in one pass, not one search per line.
  const many = "````\n".repeat(16000), t0 = Date.now();
  keyLines(many);
  assert.ok(Date.now() - t0 < 500, `took ${Date.now() - t0} ms`);
});

test("a CRLF key line that already ends in a backslash hard break is left as written, as its LF twin is", async () => {
  const { keyLines } = await import("../web/shell/markdown.mjs");
  assert.equal(keyLines("**Key:** a\\\n**Key:** b\n"), "**Key:** a\\\n**Key:** b\n");
  assert.equal(keyLines("**Key:** a\\\r\n**Key:** b\r\n"), "**Key:** a\\\r\n**Key:** b\r\n");
  assert.equal(keyLines("**Key:** a  \r\n**Key:** b\r\n"), "**Key:** a  \r\n**Key:** b\r\n");
  // A CRLF key line with no break of its own gets the two spaces before its CR.
  assert.equal(keyLines("**Key:** a\r\n**Key:** b\r\n"), "**Key:** a  \r\n**Key:** b\r\n");
});
