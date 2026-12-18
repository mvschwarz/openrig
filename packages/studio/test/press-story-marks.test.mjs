// Story marks (press.mjs "STORY MARKS"): what a front page's Cards view can lift, read the way the frame reads tags, with every mark it
// leaves out named. The Press skill checks a page with storyMarks() before it writes it.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { storyMarks, STORY_LIMITS } from "../server/places/lib/press-read.mjs";
import { parsePiece } from "../server/places/lib/press.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FRONT = path.join(HERE, "fixtures", "press", "project", "press", "2026-12-03", "front-page.r2.html");
const story = (attrs, body = "<h2>x</h2>") => `<article data-story ${attrs}>${body}</article>`;

test("the sample front page: a lead and two more stories, the band, At risk, two briefs and the quiet line; it still passes the header rules", () => {
  const text = fs.readFileSync(FRONT, "utf8");
  assert.equal(parsePiece("2026-12-03/front-page.r2.html", text).ok, true);
  assert.deepEqual(storyMarks(text), { stories: [{ title: "Checkout is two screens now", summary: "The new flow asks for a table and a time on one screen, then confirms and charges on the next.", workstream: "booking", lead: true },
    { title: "Online orders are ready, bar one number", summary: "Everything is wired and tested; the card reader won't take real orders until the sales-tax number is on file.", workstream: "payments", lead: false },
    { title: "Refund questions halved", summary: "Putting the refund window first in the FAQ halved the questions in a day.", workstream: "support", lead: false }],
    briefs: 2, band: true, atRisk: true, quiet: true, why: [] });
});

test("attributes are read as a browser reads them: any order, unquoted, references decoded, the first repeated one wins", () => {
  const m = storyMarks(`<ARTICLE DATA-SUMMARY='Payouts reached &quot;all&quot; cafés.' data-workstream=payments DATA-STORY data-title="Online orders &amp; refunds" data-title="ignored">x</ARTICLE><p data-quiet>Quiet today</p>`);
  assert.deepEqual(m.stories, [{ title: "Online orders & refunds", summary: 'Payouts reached "all" cafés.', workstream: "payments", lead: false }]);
  assert.equal(m.quiet, true); assert.deepEqual(m.why, []);
});

test("a mark that breaks a rule is left out with its reason; the rest still count", () => {
  const m = storyMarks([
    story(`data-title="Good" data-summary="Fine."`),
    story(`data-summary="No title."`),
    story(`data-title="No summary"`),
    `<section data-story data-title="A section" data-summary="Wrong element."></section>`,
    story(`data-title="${"t".repeat(201)}" data-summary="Long."`),
    story(`data-title="Bad ws" data-summary="x" data-workstream="Not An Id"`),
    story(`data-title="Lead one" data-summary="x" data-lead`),
    story(`data-title="Lead two" data-summary="x" data-lead`),
    `<li data-brief data-workstream="BAD">b</li><li data-brief>ok</li>`,
  ].join(""));
  assert.deepEqual(m.stories.map((s) => [s.title, s.lead]), [["Good", false], ["Lead one", true], ["Lead two", false]]);
  assert.equal(m.briefs, 1);
  assert.deepEqual(m.why, [
    "story 2: it has no data-title",
    'story 3 ("No summary"): it has no data-summary',
    'story 4 ("A section"): data-story goes on an <article>, not a <section>',
    `story 5 ("${"t".repeat(60)}"): its data-title is longer than one line of 200 characters`,
    'story 6 ("Bad ws"): its data-workstream "Not An Id" isn\'t a workstream id',
    'story 8 ("Lead two"): a second data-lead; the first lead stands',
    'a brief\'s data-workstream "BAD" isn\'t a workstream id',
  ]);
});

test("the bounds: 12 stories and 30 briefs, the rest left out and said", () => {
  const m = storyMarks(Array.from({ length: 14 }, (_, i) => story(`data-title="S${i}" data-summary="x"`)).join("") + "<li data-brief>b</li>".repeat(31));
  assert.equal(m.stories.length, STORY_LIMITS.stories); assert.equal(m.briefs, STORY_LIMITS.briefs);
  assert.equal(m.why.filter((w) => /more than 12 stories/.test(w)).length, 2);
  assert.equal(m.why.filter((w) => /more than 30 briefs/.test(w)).length, 1);
});

test("a page with no marks has none (Page only), and nothing throws on odd input", () => {
  assert.deepEqual(storyMarks("<p>hi</p>"), { stories: [], briefs: 0, band: false, atRisk: false, quiet: false, why: [] });
  for (const x of [null, undefined, "", "<article data-story data-title=\"x", "<<<>>>"]) assert.doesNotThrow(() => storyMarks(x));
});

test("comments and raw text are not story marks, so archived examples never become Cards", () => {
  const hidden = story('data-title="Hidden" data-summary="Not a story"');
  const m = storyMarks(`<!-- ${hidden}<p data-band>old band</p> --><script>${JSON.stringify(hidden)}</script><style>.x::after{content:'${hidden}'}</style><textarea>${hidden}</textarea><title>${hidden}</title>`);
  assert.deepEqual(m, { stories: [], briefs: 0, band: false, atRisk: false, quiet: false, why: [] });
});

test("at most 20 reasons, then how many more", async () => {
  const { WHY_MAX } = await import("../server/places/lib/press-read.mjs");
  const m = storyMarks(`<article data-story data-title="ok" data-summary="fine">x</article>` + "<article data-story>bad</article>".repeat(500));
  assert.equal(m.why.length, WHY_MAX + 1);
  assert.equal(m.why.at(-1), `and ${500 - WHY_MAX} more`);
});
