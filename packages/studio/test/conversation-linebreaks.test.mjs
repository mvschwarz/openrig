// Product feedback: a message typed as four lines showed as one paragraph in the Conversation. A message keeps
// its single line breaks (people and agents write short lines on purpose); a file or an item body keeps Markdown's own paragraphs.
import test from "node:test"; import assert from "node:assert/strict";
import { markdown } from "../web/shell/markdown.mjs";
const ctx = { href: () => "/x", api: async () => ({ ok: false }) };
const brs = (h) => (h.match(/<br>/g) ?? []).length;

test("a message's four typed lines stay four lines; a file's don't change", async () => {
  const typed = "Morning team\nThe banner is live\nThe price page is next\nThanks";
  const msg = await markdown(typed, { ctx, breaks: true });
  assert.equal(brs(msg), 3); assert.match(msg, /Morning team<br>The banner is live<br>The price page is next<br>Thanks/);
  assert.equal(brs(await markdown(typed, { ctx })), 0, "files and item bodies: Markdown's own paragraphs, as before");
});

test("an agent's Markdown still renders, with its single breaks kept and code left alone", async () => {
  const h = await markdown("**Done:**\n- the banner\n- the price page\n\nSteps:\n1. open Files\n2. pick the page\n\n```\nline one\nline two\n```\nAddress:\n1 Main St\nSpringfield", { ctx, breaks: true });
  assert.match(h, /<strong>Done:<\/strong>/); assert.match(h, /<li>the banner<\/li>/); assert.match(h, /<ol>\s*<li>open Files<\/li>/);
  assert.match(h, /<pre><code>line one\nline two\n<\/code><\/pre>/, "no <br> inside code");
  assert.match(h, /Address:<br>1 Main St<br>Springfield/);
});
