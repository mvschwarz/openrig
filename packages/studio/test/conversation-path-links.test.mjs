// The operator handed the person "/home/<you>/seed-swap/index.html" as text, and a bare path
// isn't a link. In an agent's Conversation (pathLinks), a bare absolute path that names a file in Files becomes its Files link; one that
// doesn't stays as written, with no "(not available)". A safety net under the result-link guidance.
import test from "node:test";
import assert from "node:assert/strict";
import { markdown } from "../web/shell/markdown.mjs";

const ctx = { href: (t) => (t.file ? `/files/${t.file.root}/${t.file.path}` : "#"),
  api: async (url) => { const target = new URL(url, "http://x").searchParams.get("target");
    return target === "/home/ana/seed-swap/index.html" ? { ok: true, file: { root: "seed-swap", path: "index.html" } } : { ok: false }; } };

test("a bare path to a file in Files links; one that isn't stays text; code and the Markdown form are as before", async () => {
  const out = await markdown("Your page is ready: /home/ana/seed-swap/index.html. It runs on /usr/bin/node.", { ctx, pathLinks: true, breaks: true });
  assert.match(out, /<a class="lnkin" href="\/files\/seed-swap\/index\.html">\/home\/ana\/seed-swap\/index\.html<\/a>/);
  assert.match(out, /runs on \/usr\/bin\/node\./, "not in Files: as written");
  assert.doesNotMatch(out, /not available/);
  const code = await markdown("Run `cat /home/ana/seed-swap/index.html`", { ctx, pathLinks: true });
  assert.doesNotMatch(code, /lnkin/, "inside code: untouched");
  const md = await markdown("See [the page](/home/ana/gone.html)", { ctx, pathLinks: true });
  assert.match(md, /the page <span class="gone">\(not available\)<\/span>/, "an explicit link that resolves to nothing still says so");
  const off = await markdown("Your page: /home/ana/seed-swap/index.html", { ctx });
  assert.doesNotMatch(off, /lnkin/, "without pathLinks (a file, a post): no change");
});
