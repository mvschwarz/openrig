// Files once opened blank, with two 404s and a 12-15 s wait. The page now says it's reading while it
// reads, and says Files isn't answering (the host's 503) with Try again, never as an empty or missing folder.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

// Files draws through the template layer, so the page's checks (Reading, not answering with Try again, Try again reading
// again, a real miss, the quick look's picture) run in a browser: test/browser/files.html (harness.run()).
test("not answering is the host's 503 or no answer at all, never a missing or empty folder", () => {
  const src = fs.readFileSync(new URL("../web/places/files/index.mjs", import.meta.url), "utf8");
  assert.ok(src.includes("const unanswered = (r) => r && r.ok === false && (r.status === 503 || r.status === 0);"));
  assert.ok(src.includes('${why || "Files isn\'t answering just now."} <button class="btn ghost sm" type="button" data-retry @click=${retry}>Try again</button>'));
});
