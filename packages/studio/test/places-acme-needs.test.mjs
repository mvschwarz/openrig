// Needs you as a person checks it: the collapsed preview is plain
// text, a long first line wraps instead of widening the page, and the item's evidence and bare file paths open in Files.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import needs, { plainPreview, withPaths } from "../web/places/needs/index.mjs";
import { toItem } from "../server/places/lib/items.mjs";
import { fakeEl } from './browser/tpl-string.mjs';   // The places draw with lit-html; this keeps their HTML as text

const signal = new AbortController().signal;
const withGlobals = async (fn) => {
  const before = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}) }; globalThis.location = { pathname: "/needs", search: "" }; globalThis.CSS = { escape: (s) => s };
  try { return await fn(); } finally { for (const [k, v] of Object.entries(before)) { if (v === undefined) delete globalThis[k]; else globalThis[k] = v; } }
};
const el = () => (fakeEl({ innerHTML: "", addEventListener() {}, contains: () => true, querySelector: () => null }));

test("the collapsed preview never shows Markdown's marks", () => {
  assert.equal(plainPreview("**Question:** Merge PR #55, so sections land in `template` order"), "Question: Merge PR #55, so sections land in template order");
  assert.equal(plainPreview("## Choose a [layout](SPEC.md) for _page 2_"), "Choose a layout for page 2");
  assert.equal(plainPreview("- ![the header](/home/acme/media/p2.png) is Times"), "the header is Times");
  assert.equal(plainPreview("2 * 3 = 6 and snake_case_name stay"), "2 * 3 = 6 and snake_case_name stay", "not every * or _ is emphasis");
});

test("bare absolute paths become Files links; code and existing links are left alone", () => {
  assert.equal(withPaths("See /home/acme/media/page-2.png for the header."), "See [/home/acme/media/page-2.png](</home/acme/media/page-2.png> \"\uE000\") for the header.");
  assert.equal(withPaths("Run `cat /etc/hosts` then [x](/a/b.md)"), "Run `cat /etc/hosts` then [x](/a/b.md)");
  assert.equal(withPaths("```\n/home/acme/a.txt\n```"), "```\n/home/acme/a.txt\n```");
  assert.equal(withPaths("See /home/acme/media/pages/ for all pages."), "See [/home/acme/media/pages/](</home/acme/media/pages/> \"\uE000\") for all pages.");
  assert.equal(withPaths("ratio 3/4 and https://example.test/a/b stay"), "ratio 3/4 and https://example.test/a/b stay", "only absolute paths");
});

test("evidenceRef reaches the item, and the opened card links it into Files", () => withGlobals(async () => {
  const it = toItem({ qitemId: "qitem-acme-evidence-1", summary: "Acme finding: header font", body: "**Question:** set it to Arial?", evidenceRef: "/home/acme/media/header.png",
    destinationSession: "sam@external", sourceSession: "lead@workshop", state: "pending", tags: [] }, { who: { person: { entityId: "sam" }, agents: null } });
  assert.equal(it.evidence, "/home/acme/media/header.png");
  const item = { ...it, revision: "dr-1", layer: "current", ask: { ...(it.ask ?? {}), intent: "decision", questions: [] } };
  const ctx = { api: async (url) => (url.startsWith("/api/studio/files/resolve") ? { ok: true, file: { root: "media", path: "header.png" } }
      : { known: true, viewKey: "sam", items: [item], counts: { current: 1 }, workstreams: [], unregistered: [], none: 1, canWrite: true, canAnswer: true }),
    href: (r) => (r.file ? `/files/${r.file.root}/${r.file.path}` : "/needs"), badge() {}, go() {}, store: { get: () => null, set() {} }, lead: "lead@workshop" };
  const closed = el(); await needs.main(closed, { layer: "current", stream: "all", open: "" }, ctx, signal);
  assert.match(closed.innerHTML, /<span class="prevw">Question: set it to Arial\?<\/span>/); assert.doesNotMatch(closed.innerHTML, /\*\*Question/);
  const open = el(); await needs.main(open, { layer: "current", stream: "all", open: item.id }, ctx, signal);
  assert.match(open.innerHTML, /Evidence: <a class="lnkin" href="\/files\/media\/header\.png">header\.png<\/a>/);
}));

test("the preview wraps to two lines (home.css, loaded by Needs you) instead of widening the page", () => {
  const css = fs.readFileSync(new URL("../web/places/home/home.css", import.meta.url), "utf8");
  assert.match(css, /\.ask-card \.prevw\{white-space:normal;display:-webkit-box;-webkit-line-clamp:2;[^}]*overflow-wrap:anywhere\}/);
});
