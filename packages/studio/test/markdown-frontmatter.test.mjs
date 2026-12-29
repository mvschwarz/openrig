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
