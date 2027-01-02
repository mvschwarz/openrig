// The Press side of the digests skill, checked with Studio's own Press module (OPENRIG_STUDIO_UI_DIR pointing at a Studio UI checkout
// with server/places/lib/press.mjs; skipped without it). Names are invented.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sectionOf, nameOf, studioPost, loadPress, pressFolderOf, slugOf, hrefOf, linkWords, renderPost, postGaps, fileNext, filePage, readDay, draftJournal, draftFrontPage, band, needsOf, needsResult, waitingLines, studioGet, readNeeds, colourGaps, startPage, unfilled, STARTER_WORDS, starterWords, FRONT_WORDS as FRONT_NOTES, COLOUR_WORDS } from "../../daemon/assets/plugins/openrig-core/skills/digests/scripts/press-pieces.mjs";
import http from "node:http";
import { reminder, podReminders, POST_RULES, leadOf, zoneOf, dayIn, codeFor, workstreamBody, workstreamVerb } from "../../daemon/assets/plugins/openrig-core/skills/digests/scripts/digests.mjs";

const STUDIO_DIR = process.env.OPENRIG_STUDIO_UI_DIR || fileURLToPath(new URL("..", import.meta.url));
const press = await loadPress(STUDIO_DIR);
const skip = press ? false : "needs OPENRIG_STUDIO_UI_DIR with server/places/lib/press.mjs";
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "press-"));
const DAY = "2030-01-14";
const REV = "a".repeat(40), BASE = "b".repeat(40);

const draft = (o = {}) => ({ kind: "post", id: "app-team", date: DAY, team: "app-team", author: "builder@demo", title: "Checkout is live", summary: "The app team shipped checkout.",
  lines: [{ who: "builder@demo", at: `${DAY}T03:20:00Z`, workstream: "launch", what: "Built checkout and merged [the change](mention:1).",
    links: [{ kind: "change", target: `github.com/demo/app@${BASE}..${REV}`, text: "The change" }] }], ...o });
const page = (h, body = "<article data-story><h2>Story</h2><p>Words.</p></article>") =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${h.title}</title><style>body{font:16px serif}</style></head><body>\n<script type="application/openrig-press+json">${JSON.stringify(h)}</script>\n${body}\n</body></html>\n`;

test("a link goes where a reader can open it: https as is, a change as its page in Studio (hosted or local), a Needs you ref, a Studio path; anything else stays words", { skip }, () => {
  assert.equal(hrefOf({ target: "https://github.com/demo/app/pull/7" }), "https://github.com/demo/app/pull/7");
  assert.equal(hrefOf({ target: `github.com/demo/app@${BASE}..${REV}` }), `/work/change/github.com/demo/app@${BASE}..${REV}`, "the Change page offers the forge's own page");
  // A team on another machine: its change isn't in any folder this Studio reads, so a hosted one goes to the forge's own compare
  // page and a local-only one has no address (it stays words, as the skill says).
  assert.equal(hrefOf({ target: `github.com/demo/app@${BASE}..${REV}`, elsewhere: true }), `https://github.com/demo/app/compare/${BASE}...${REV}`);
  // GitLab's compare page is under /-/ (its legacy URLs without it were removed), as Studio's own forge links have it.
  assert.equal(hrefOf({ target: `gitlab.com/demo/app@${BASE}..${REV}`, elsewhere: true }), `https://gitlab.com/demo/app/-/compare/${BASE}...${REV}`);
  assert.equal(hrefOf({ target: `app@${BASE}..${REV}`, elsewhere: true }), null);
  assert.equal(hrefOf({ target: "ND-0141" }, press), "/needs?ref=ND-0141"); assert.equal(hrefOf({ target: "ND-0141" }), null, "only Studio's own rule makes a Needs you ref");
  assert.equal(hrefOf({ target: "https://x.example/a b(c)" }), "https://x.example/a%20b%28c%29", "a ) or a space can't break the link");
  assert.equal(hrefOf({ target: "/home/2030-01-14/posts/checkout" }), "/home/2030-01-14/posts/checkout");
  assert.equal(hrefOf({ target: "decision-20300113-0900-checkout-provider" }), null, "a decision id has no address a reader opens");
  assert.equal(hrefOf({ target: `app@${BASE}..${REV}` }), `/work/change/app@${BASE}..${REV}`, "a local repo's change opens in Studio too");
  assert.equal(hrefOf({ target: `app@${REV}` }), `/work/change/app@${REV}`);
  assert.equal(hrefOf({ target: "app@nothex" }), null);
  assert.equal(hrefOf({ target: `github.example.org/team/app@${BASE}..${REV}` }), `https://github.example.org/team/app/compare/${BASE}...${REV}`, "another forge host keeps its own compare page");
  assert.equal(hrefOf({ target: "//evil.example/x" }), null);
  assert.equal(linkWords("Merged [the change](mention:1) per [the call](mention:2).", [{ target: "https://x.example/c" }, { target: "decision-20300113-0900-x" }]),
    "Merged [the change](https://x.example/c) per the call.");
  assert.equal(slugOf("App Team!"), "app-team"); assert.equal(slugOf("---"), null);
});

test("a finished post renders as Markdown with only the Press fields, and Studio's own parser accepts it", { skip }, () => {
  const text = renderPost(draft({ title: 'Checkout is "live"' }), { press, at: new Date(`${DAY}T06:00:00Z`) });
  const got = press.parsePiece(`${DAY}/posts/app-team.md`, text, null);
  assert.equal(got.ok, true, JSON.stringify(got.reasons));
  assert.deepEqual([got.piece.kind, got.piece.author, got.piece.title, got.piece.summary, got.piece.workstream], ["post", "builder@demo", 'Checkout is "live"', "The app team shipped checkout.", "launch"]);
  assert.match(got.piece.body, new RegExp(`\\[the change\\]\\(/work/change/github\\.com/demo/app@${BASE}\\.\\.${REV}\\)`));
  assert.doesNotMatch(text, /facts|rules|notes|mention:/, "the draft's notes and mention markers never reach the file");
  // Two workstreams: the post lists both (its first the main one), so each one's journal finds it.
  const two = draft({ lines: [...draft().lines, { who: "checker@demo", workstream: "billing", what: "Checked receipts.", links: [] }] });
  if (press.LIMITS?.workstreams) {   // a Studio whose posts may list workstreams
    const both = press.parsePiece(`${DAY}/posts/app-team.md`, renderPost(two, { press }), null).piece;
    assert.deepEqual([both.workstream, both.workstreams], ["launch", ["launch", "billing"]]);
  }
  // A Needs you ref among the links becomes the post's needs.
  const need = draft({ lines: [{ who: "builder@demo", what: "[The pricing call](mention:1) waits on Dana.", links: [{ kind: "need", target: "ND-0141" }] }] });
  const n = press.parsePiece(`${DAY}/posts/app-team.md`, renderPost(need, { press }), null);
  assert.deepEqual(n.piece.needs, ["ND-0141"]); assert.match(n.piece.body, /\[The pricing call\]\(\/needs\?ref=ND-0141\)/);
});

test("a draft's date, author or workstream can't add front-matter keys of its own", { skip }, () => {
  const at = new Date(`${DAY}T06:00:00Z`);
  const parsed = (d) => press.parsePiece(`${DAY}/posts/app-team.md`, renderPost(d, { press, at }), null);
  // A newline in the author would otherwise start a new "key: value" line: an extra needs list, a forged author.
  assert.equal(parsed(draft({ author: "builder@demo\nneeds: [ND-0001]" })).ok, false, "a newline in the author is not a header key");
  assert.equal(parsed(draft({ date: `${DAY}\nneeds: [ND-0001]` })).ok, false, "a newline in the date is not a header key");
  assert.equal(parsed(draft({ lines: [{ who: "builder@demo", workstream: "launch\nneeds: [ND-0001]", what: "Built checkout." }] })).ok, false, "a newline in the workstream is not a header key");
  // The legitimate values still parse to themselves.
  const ok = parsed(draft());
  assert.equal(ok.ok, true, JSON.stringify(ok.reasons));
  assert.deepEqual([ok.piece.date, ok.piece.author, ok.piece.workstream], [DAY, "builder@demo", "launch"]);
});

test("a post with no title or no sentence isn't ready, with every reason", () => {
  const why = postGaps(draft({ title: " ", lines: [{ what: "" }] }));
  assert.equal(why.length, 2);
});

test("a post or page with a row id, 'qitem' or 'handoff' isn't written, naming where", { skip }, () => {
  const why = postGaps(draft({ lines: [{ what: "web-builder took qitem-20300114-ab12 via handoff [the change](mention:1).", links: [{ kind: "url", target: "https://x.invalid", text: "c" }] }] }));
  assert.equal(why.length, 2); assert.match(why[0], /^Line 1 has a row id/); assert.match(why[1], /^Line 1 has 'handoff'/);
  assert.deepEqual(postGaps(draft()), [], "a plain post is ready");
  assert.match(postGaps(draft({ summary: "After the hand-off, checkout shipped." }))[0], /^The summary has 'handoff'/);
  const dir = tmp();
  const bad = filePage(dir, page({ kind: "journal", date: DAY, author: "launch-lead@demo", workstream: "launch", title: "Launch" }, "<article data-story><h2>Launch</h2><p>The qitem moved.</p></article>"), "journal", press);
  assert.match(bad.invalid[0], /^The page has a row id or the word 'qitem'/); assert.equal(fs.existsSync(path.join(dir, DAY)), false, "nothing written");
  assert.ok(filePage(dir, page({ kind: "journal", date: DAY, author: "launch-lead@demo", workstream: "launch", title: "Launch" }), "journal", press).file, "a plain page is filed");
});

test("a post's draft rules speak the post's words: title and summary, links marked; never the edition's headline or standfirst", () => {
  const all = POST_RULES.join(" ");
  assert.match(all, /title/); assert.match(all, /summary/); assert.match(all, /\(mention:1\)/);
  assert.doesNotMatch(all, /headline|standfirst|Edition:/);
  assert.match(all, /A line exists only where a record shows the work/, "the record rule stays a post rule");
  assert.match(all, /Write for the person/);
});

test("a post or page with a commit id, a test count or a command flag isn't written (a Home line must not read like an engineer's note)", { skip }, () => {
  const why = postGaps(draft({ lines: [{ what: "--html added and committed locally (d9094ec); reviewed, findings fixed, 19 tests pass [the change](mention:1).", links: [{ kind: "url", target: "https://x.invalid", text: "c" }] }] }));
  assert.deepEqual(why.map((w) => w.replace(/ \(.*$/, "")), ["Line 1 has a commit id", "Line 1 has a test count", "Line 1 has a command flag"]);
  assert.match(why[0], /\("d9094ec"\): say what was done or made/);
  for (const plain of ["The weekly report now has a web page [the change](mention:1).", "On 2030-01-14 the defaced banner was replaced [the change](mention:1).",
    "Checkout shipped — the cart keeps 2030011 items [the change](mention:1).", "Three people tested the checkout [the change](mention:1)."])
    assert.deepEqual(postGaps(draft({ lines: [{ what: plain, links: [{ kind: "url", target: "https://x.invalid", text: "c" }] }] })), [], plain);
  const dir = tmp();
  const bad = filePage(dir, page({ kind: "front-page", date: DAY, author: "lead@demo", title: "Today" }, "<article data-story><h2>Today</h2><p>Merged 3f2a9c1e, 40 tests passed.</p></article>"), "front-page", press);
  assert.match(bad.invalid[0], /^The page has a commit id/); assert.equal(fs.existsSync(path.join(dir, DAY)), false, "nothing written");
  // The band's list of what finished quotes the rows as they are: the records, not the writer's prose, so it isn't refused for them.
  // A whole front page (a band, a marked story), so it's filed unless the list's words are read as the page's.
  const band = (list) => `<div data-band><p>SINCE YESTERDAY MORNING · 24 hours · Fri 07:00 to Sat 07:00</p>${list}</div>
<article data-story data-title="Routing works again" data-summary="Requests reach the right machine again."><h2>Routing works again</h2><p>Routing was fixed.</p></article>`;
  const listed = filePage(tmp(), page({ kind: "front-page", date: DAY, author: "lead@demo", title: "Today" },
    band('<details class="finished" data-finished><summary>What finished</summary><ul><li>Fix --host routing at 1a2b3c4d <span class="who">builder</span></li></ul></details>')), "front-page", press);
  assert.equal(listed.invalid, undefined, `the list's words aren't the page's: ${listed.invalid}`);
  assert.ok(listed.file && fs.existsSync(listed.file), "the page is filed");
  // The writer may wrap the list in a block of their own: the list inside it is still the records, and the block's own words still checked.
  const wrapped = (inner) => filePage(tmp(), page({ kind: "front-page", date: DAY, author: "lead@demo", title: "Today" },
    band(`<details class="more"><summary>More</summary>${inner}<details data-finished><summary>What finished</summary><ul><li>Fix --host routing at 1a2b3c4d <span class="who">builder</span></li></ul></details></details>`)), "front-page", press);
  const nested = wrapped("<p>The night's work.</p>");
  assert.equal(nested.invalid, undefined, `a list inside a block of the writer's is still exempt: ${nested.invalid}`);
  assert.ok((wrapped("<p>Merged 3f2a9c1e.</p>").invalid ?? []).some((w) => /commit id/.test(w)), "the outer block's own words are still checked");
  // Only the real mark: "data-finished" as text in a story's own <details> (a quoted value) is the writer's prose, and checked.
  for (const spoof of ['<details title="data-finished">', "<details class='x' data-title=\"data-finished\">", '<details data-finishedish>']) {
    const prose = filePage(tmp(), page({ kind: "front-page", date: DAY, author: "lead@demo", title: "Today" },
      band(`${spoof}<summary>Notes</summary><p>Fix --host routing at 1a2b3c4d</p></details>`)), "front-page", press);
    assert.ok((prose.invalid ?? []).some((w) => /commit id/.test(w)), `${spoof}: still checked (${prose.invalid})`);
  }
});

test("filing a piece writes the next version and never over a published one; Studio's refusal writes nothing", { skip }, () => {
  const dir = tmp(), text = renderPost(draft(), { press });
  const a = fileNext(dir, { kind: "post", date: DAY, slug: "app-team" }, text, press);
  assert.equal(path.basename(a.file), "app-team.md"); assert.equal(a.link, `/home/${DAY}/posts/app-team`);
  const b = fileNext(dir, { kind: "post", date: DAY, slug: "app-team" }, text.replace("Checkout is live", "Checkout is live (corrected)"), press);
  assert.equal(path.basename(b.file), "app-team.r2.md");
  assert.equal(fs.readFileSync(a.file, "utf8"), text, "the first version is untouched");
  const bad = fileNext(dir, { kind: "post", date: DAY, slug: "app-team" }, renderPost(draft({ title: "x".repeat(201) }), { press }), press);
  assert.ok(bad.invalid?.length, "a title over 200 characters is refused");
  assert.deepEqual(fs.readdirSync(path.join(dir, DAY, "posts")).sort(), ["app-team.md", "app-team.r2.md"], "nothing else, no temporary file left");
});

test("a lead's own page is filed from its header; a wrong kind or no header is refused", { skip }, () => {
  const dir = tmp();
  const ok = filePage(dir, page({ kind: "journal", date: DAY, author: "launch-lead@demo", workstream: "launch", title: "Launch: checkout is live", drewOn: ["app-team"] }), "journal", press);
  assert.equal(path.relative(dir, ok.file), path.join(DAY, "journals", "launch.html")); assert.equal(ok.link, `/home/${DAY}/journals/launch`);
  assert.match(filePage(dir, page({ kind: "journal", date: DAY, author: "launch-lead@demo", workstream: "launch", title: "t" }), "front-page", press).invalid[0], /isn't a front-page/);
  assert.match(filePage(dir, "<html><body>no header</body></html>", "journal", press).invalid[0], /no header/);
  const fp = filePage(dir, page({ kind: "front-page", date: DAY, author: "top-lead@demo", title: "Checkout is live", drewOn: ["journal:launch"] }, MARKED), "front-page", press);
  assert.equal(path.relative(dir, fp.file), path.join(DAY, "front-page.html"));
});

const MARKED = `<p data-band>SINCE YESTERDAY MORNING · 24 hours · Fri 07:00 to Sat 07:00</p>
<article data-story data-title="Checkout is live" data-summary="Payments shipped the new checkout overnight." data-workstream="payments" data-lead><h2>Checkout is live</h2><p>Words.</p></article>
<ul><li data-brief data-workstream="launch">Launch moved its date.</li></ul>`;
test("a front page's story marks are checked the way Studio's Cards reads them: a mark it would leave out is refused, with every reason", { skip: skip || (press && !press.storyMarks && "needs a Studio with story marks (press-read.mjs storyMarks)") }, () => {
  const dir = tmp(), h = { kind: "front-page", date: DAY, author: "top-lead@demo", title: "Checkout is live" };
  const bad = filePage(dir, page(h, `<div data-story data-title="Checkout is live"><p>Words.</p></div>
<article data-story data-title="Second" data-summary="One." data-workstream="Not An Id"></article>`), "front-page", press);
  assert.equal(bad.invalid.length, 2, bad.invalid.join(" | "));
  assert.match(bad.invalid[0], /^Cards would leave out story 1 \("Checkout is live"\): data-story goes on an <article>.*no data-summary/);
  assert.match(bad.invalid[1], /story 2 .*isn't a workstream id/);
  assert.ok(!fs.existsSync(path.join(dir, DAY)), "nothing written");
  const ok = filePage(dir, page(h, MARKED), "front-page", press);
  assert.deepEqual(ok.cards, { stories: 1, briefs: 1, lead: true, band: true });
  // No marks at all: refused, with both reasons (every front page keeps its band and marks its stories, or its quiet line).
  const plain = filePage(dir, page(h, "<p>A quiet night.</p>"), "front-page", press);
  assert.deepEqual(plain.invalid?.map((w) => w.split(":")[0]), ["the page has no band", "no story is marked for Cards"]);
  // A quiet page: its band and its quiet line, no story: filed.
  const quiet = filePage(dir, page({ ...h, title: "A quiet day" }, '<p data-band>SINCE YESTERDAY MORNING</p><p data-quiet>A quiet day: nothing new since yesterday.</p>'), "front-page", press);
  assert.deepEqual(quiet.cards, { stories: 0, briefs: 0, lead: false, band: true }, "a quiet page: band and quiet line");
  assert.equal(filePage(dir, page({ ...h, kind: "journal", workstream: "launch" }), "journal", press).cards, undefined, "a journal's marks aren't Cards'");
});

test("a journal's notes: the posts about its workstream, the posts that name none, the header to start from; unreadable files named", { skip }, () => {
  const dir = tmp();
  const at = new Date(`${DAY}T05:00:00Z`), until = Date.parse(`${DAY}T06:15:00Z`);   // in the window (UTC): the 24 hours to 07:00
  fileNext(dir, { kind: "post", date: DAY, slug: "app-team" }, renderPost(draft(), { press, at }), press);
  const two = draft({ id: "site-team", author: "writer@demo", lines: [{ who: "writer@demo", workstream: "launch", what: "Wrote the page." }, { who: "writer@demo", workstream: "brand", what: "Picked the font." }] });
  fileNext(dir, { kind: "post", date: DAY, slug: "site-team" }, renderPost(two, { press, at }), press);
  fs.writeFileSync(path.join(dir, DAY, "posts", "broken.md"), "no front matter\n");
  const d = draftJournal(dir, { workstream: "launch", date: DAY, author: "launch-lead@demo", until }, press);
  if (press.LIMITS?.workstreams) {   // a Studio whose posts may list workstreams: site-team (launch and brand) was filed
    assert.deepEqual(d.posts.map((p) => p.id), ["app-team", "site-team"], "site-team tells launch and brand: in both journals");
    assert.deepEqual(d.posts.map((p) => p.section ?? null), [null, "- Wrote the page."], "a post across workstreams gives this journal its own section");
  } else assert.deepEqual(d.posts.map((p) => p.id), ["app-team"]);
  assert.deepEqual(d.unfiledPosts, []);
  assert.equal(d.unreadable.length, 1); assert.match(d.unreadable[0].reasons[0], /no header/);
  assert.match(d.header, /"kind":"journal"/); assert.match(d.header, press.LIMITS?.workstreams ? /"drewOn":\["app-team","site-team"\]/ : /"drewOn":\["app-team"\]/);
  assert.equal(d.posts[0].link, `/home/${DAY}/posts/app-team`);
});

test("a morning journal reads last night's posts (filed the day before); drewOn names them as <that day>/<id> where Studio reads that, so they sit under the journal", { skip }, () => {
  const dir = tmp(), LA = "America/Los_Angeles", D = "2030-01-15", Y = "2030-01-14";
  const post = (slug, date, at, ws = "launch") => fileNext(dir, { kind: "post", date, slug }, renderPost(draft({ id: slug, date, lines: [{ who: "builder@demo", workstream: ws, what: "Did it." }] }), { press, at: new Date(at) }), press);
  post("evening", Y, "2030-01-15T06:00:00Z");   // 22:00 Pacific the day before: in this morning's journal
  post("early", D, "2030-01-15T13:00:00Z");     // 05:00 Pacific this morning
  post("stale", Y, "2030-01-14T12:00:00Z");     // 04:00 Pacific the day before: yesterday's edition, not this one
  post("other", D, "2030-01-15T13:10:00Z", "brand");
  const d = draftJournal(dir, { workstream: "launch", date: D, author: "launch-lead@demo", timeZone: LA, until: Date.parse("2030-01-15T14:15:00Z") }, press);
  assert.deepEqual(d.posts.map((p) => [p.id, p.date, p.link]), [["evening", Y, `/home/${Y}/posts/evening`], ["early", D, `/home/${D}/posts/early`]]);
  // A Studio that reads <the day before>/<id> (press.mjs dayBeforeId) nests last night's post under this journal; an older one refuses
  // that form, so there drewOn keeps today's only and the post is linked in the words.
  if (typeof press.dayBeforeId === "function") assert.match(d.header, /"drewOn":\["early","2030-01-14\/evening"\]/);
  else assert.match(d.header, /"drewOn":\["early"\]/);
  const old = draftJournal(dir, { workstream: "launch", date: D, author: "launch-lead@demo", timeZone: LA, until: Date.parse("2030-01-15T14:15:00Z") }, { ...press, dayBeforeId: undefined });
  assert.match(old.header, /"drewOn":\["early"\]/, "an older Studio: today's only");
  assert.match(d.note, /the day before's as <that day>\/<id>/);
  if (typeof press.dayBeforeId === "function") assert.deepEqual(press.checkHeader({ ...JSON.parse(/\{.*\}/.exec(d.header)[0]), title: "Launch moved" }, { kind: "journal", date: D, slug: "launch" }), [], "Studio's own rules accept the header");
});

test("journal windows tile: each starts where the workstream's last journal was written, else at the day before's 06:00; a backfill ends at its own day's", { skip }, () => {
  const dir = tmp(), LA = "America/Los_Angeles", D = "2030-01-15", Y = "2030-01-14";
  const post = (slug, date, at) => fileNext(dir, { kind: "post", date, slug }, renderPost(draft({ id: slug, date, lines: [{ who: "builder@demo", workstream: "launch", what: "Did it." }] }), { press, at: new Date(at) }), press);
  post("gap", Y, "2030-01-14T14:20:00Z");      // 06:20 Pacific the day before: after that day's 06:00 journal, before its 07:00 page
  post("evening", Y, "2030-01-15T06:00:00Z");  // 22:00 Pacific
  const ids = (o) => draftJournal(dir, { workstream: "launch", date: D, author: "l@demo", timeZone: LA, until: Date.parse("2030-01-15T14:15:00Z"), ...o }, press).posts.map((p) => p.id);
  assert.deepEqual(ids(), ["gap", "evening"], "no journal yet: from the day before's 06:00, so the post after that journal isn't lost");
  const page = (at) => `<!doctype html><script type="application/openrig-press+json">${JSON.stringify({ kind: "journal", date: Y, author: "l@demo", workstream: "launch", title: "Yesterday", at })}</script><p>Words.</p>`;
  fs.mkdirSync(path.join(dir, Y, "journals"), { recursive: true });
  fs.writeFileSync(path.join(dir, Y, "journals", "launch.html"), page("2030-01-14T15:00:00Z"));   // that journal ran late, at 07:00
  assert.deepEqual(ids(), ["evening"], "from the last journal's own time: the 06:20 post was in it");
  fs.mkdirSync(path.join(dir, D, "journals"), { recursive: true });
  fs.writeFileSync(path.join(dir, D, "journals", "launch.html"), page("2030-01-15T14:16:00Z").replaceAll(Y, D));   // this morning's journal, written
  assert.deepEqual(ids(), ["evening"], "a second draft the same morning (a revision) keeps this edition's window");
  const back = draftJournal(dir, { workstream: "launch", date: Y, author: "l@demo", timeZone: LA, until: Date.parse("2030-01-15T14:15:00Z") }, press);
  assert.deepEqual(back.posts.map((p) => p.id), [], "a backfill for an earlier day ends at that day's 06:00, never now");
});

test("the front page's notes: journals, the posts no journal used, the Needs you links, and the band naming its own 24 hours", { skip }, () => {
  const dir = tmp();
  const night = { at: new Date(`${DAY}T05:00:00Z`) };   // within the band: the 24 hours to 07:00 Pacific (15:00Z)
  fileNext(dir, { kind: "post", date: DAY, slug: "app-team" }, renderPost(draft(), { press, ...night }), press);
  fileNext(dir, { kind: "post", date: DAY, slug: "other" }, renderPost(draft({ id: "other", lines: [{ who: "builder@demo", what: "[A call](mention:1) waits.", links: [{ target: "ND-0007" }] }] }), { press, ...night }), press);
  filePage(dir, page({ kind: "journal", date: DAY, author: "launch-lead@demo", workstream: "launch", title: "Launch", drewOn: ["app-team"], at: `${DAY}T05:00:00Z` }), "journal", press);
  const d = draftFrontPage(dir, { date: DAY, author: "top-lead@demo", timeZone: "America/Los_Angeles" }, press);
  assert.deepEqual(d.journals.map((j) => j.id), ["launch"]); assert.deepEqual(d.otherPosts.map((p) => p.id), ["other"]);
  assert.deepEqual(d.needs, [{ ref: "ND-0007", link: "/needs?ref=ND-0007" }]);
  assert.equal(d.band.words, "SINCE YESTERDAY MORNING · 24 hours · Sun 07:00 to Mon 07:00");
  assert.equal(d.band.to, "2030-01-14T15:00:00.000Z", "07:00 Pacific on the day");
  assert.equal(d.band.from, "2030-01-13T15:00:00.000Z", "07:00 Pacific the day before: 24 hours");
  assert.match(d.header, /"drewOn":\["journal:launch","other"\]/);
});

test("the band follows the owner's time zone across a daylight change", () => {
  assert.equal(band("2030-07-01", "America/Los_Angeles").to, "2030-07-01T14:00:00.000Z");
  assert.equal(band("2030-07-01", "Europe/London").to, "2030-07-01T06:00:00.000Z");
  // The mornings the clocks change: both edges stay at 07:00 local, and the band says how many hours it holds.
  const spring = band("2027-03-14", "America/Los_Angeles"), fall = band("2027-11-07", "America/Los_Angeles");
  assert.deepEqual([spring.from, spring.to, spring.words], ["2027-03-13T15:00:00.000Z", "2027-03-14T14:00:00.000Z", "SINCE YESTERDAY MORNING · 23 hours · Sat 07:00 to Sun 07:00"]);
  assert.deepEqual([fall.from, fall.to, fall.words], ["2027-11-06T14:00:00.000Z", "2027-11-07T15:00:00.000Z", "SINCE YESTERDAY MORNING · 25 hours · Sat 07:00 to Sun 07:00"]);
  assert.equal(band("2027-03-28", "Europe/London").words, "SINCE YESTERDAY MORNING · 23 hours · Sat 07:00 to Sun 07:00");
  // One day's cutoff is the next day's start.
  assert.equal(band("2030-01-15", "America/Los_Angeles").from, band("2030-01-14", "America/Los_Angeles").to);
});

test("a front page written by hand at another time (--through-now) covers from the same start up to then, and its band says where it ends", () => {
  const at = Date.parse("2030-01-15T21:10:42Z");   // 13:10 in Los Angeles
  const b = band("2030-01-15", "America/Los_Angeles", at);
  assert.deepEqual([b.from, b.to, b.words], ["2030-01-14T15:00:00.000Z", "2030-01-15T21:10:00.000Z", "SINCE YESTERDAY MORNING · 30 hours · Mon 07:00 to Tue 13:10"]);
  // Before the cutoff (02:00 in Los Angeles) the page told 19 hours: its band says so, never a cutoff its reads didn't reach.
  const night = band("2030-01-15", "America/Los_Angeles", Date.parse("2030-01-15T10:00:00Z"));
  assert.deepEqual([night.from, night.to, night.words], ["2030-01-14T15:00:00.000Z", "2030-01-15T10:00:00.000Z", "SINCE YESTERDAY MORNING · 19 hours · Mon 07:00 to Tue 02:00"]);
  assert.deepEqual(band("2030-01-15", "America/Los_Angeles", null), band("2030-01-15", "America/Los_Angeles"));
});

test("a piece written exactly at the cutoff is on one front page, not two", { skip }, () => {
  const dir = tmp(), next = "2030-01-15";
  fileNext(dir, { kind: "post", date: DAY, slug: "at-cutoff" }, renderPost(draft({ id: "at-cutoff" }), { press, at: new Date(`${DAY}T07:00:00.000Z`) }), press);
  const today = draftFrontPage(dir, { date: DAY, author: "top@demo", timeZone: "UTC" }, press);
  const tomorrow = draftFrontPage(dir, { date: next, author: "top@demo", timeZone: "UTC" }, press);
  assert.deepEqual(today.otherPosts.map((p) => p.id), ["at-cutoff"], "it closes this morning's band");
  assert.deepEqual(tomorrow.otherPosts.map((p) => p.id), [], "and isn't in the next one");
});

test("Studio's own fixtures (a busy day with a broken file) read as the front page's notes", { skip: skip || !fs.existsSync(path.join(STUDIO_DIR ?? "", "test/fixtures/press/project/press")) }, () => {
  const dir = path.join(STUDIO_DIR, "test/fixtures/press/project/press");
  const days = fs.readdirSync(dir).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
  const busy = days.map((d) => ({ d, n: readDay(dir, d, "posts", press).pieces.length })).sort((a, b) => b.n - a.n)[0].d;
  const js = readDay(dir, busy, "journals", press).pieces;
  assert.ok(js.length >= 1 && readDay(dir, busy, "posts", press).broken.length >= 1, "a busy day with journals and a broken file");
  for (const j of js) assert.match(press.pieceLink(j), new RegExp(`^/home/${busy}/journals/[a-z0-9-]+$`));
});

test("the Press folder is Studio's rule, and an older Studio version without the Press says so", { skip }, () => {
  const got = pressFolderOf(press, { roots: { work: "/w" }, home: { editions: { root: "work", path: "project/briefings" } } });
  assert.equal(got.dir, path.join("/w", "project", "press"));
  assert.match(pressFolderOf(null, {}).why, /before the Press/);
  assert.equal(pressFolderOf(null, {}, { "press-folder": "/x/press" }).dir, "/x/press");
});

test("setup's reminders name the Press commands", () => {
  const post = reminder({ kind: "post", name: "app-team", lead: "builder@demo", me: "builder@demo", specDir: "/s" });
  assert.match(post.yaml, /draft post --pod app-team/); assert.match(post.yaml, /write post <your draft>/);
  const fp = reminder({ kind: "front-page", name: "America/Los_Angeles", lead: "top@demo", me: "top@demo", specDir: "/s" });
  assert.match(fp.yaml, /draft front-page --tz America\/Los_Angeles/);
  assert.equal(fp.spec, "/s/front-page-America-Los_Angeles.yaml", "one file in the spec folder: a time zone's / made a folder --register couldn't write");
  const j = reminder({ kind: "journal", name: "booking", lead: "web-lead@demo", me: "web-lead@demo", specDir: "/s" });
  assert.match(j.yaml, /draft journal booking/); assert.match(j.yaml, /write journal <your page>/); assert.doesNotMatch(j.yaml, /edition/);
});

test("a team's default writer is its seat named lead, else the first seat (ps lists by name)", () => {
  assert.equal(leadOf({ pod: "workshop", seats: ["workshop-build@cr", "workshop-guide@cr", "workshop-lead@cr", "workshop-review@cr"] }), "workshop-lead@cr");
  assert.equal(leadOf({ pod: "web", seats: ["web-builder@h", "web-qa@h"] }), "web-builder@h");
  assert.equal(leadOf({ pod: "web", seats: [] }), undefined);
});

test("a pod's reminders: the post one and the older one, this pod and lead only; an unreadable list says so", () => {
  const spec = (verb, pod) => `message: "node /x/digests.mjs draft ${verb} --pod ${pod}, then write."`;
  const jobs = [
    { jobId: "T1", policy: "periodic-reminder", targetSession: "lead@demo", state: "active", specYaml: spec("team", "app-team") },
    { jobId: "P1", policy: "periodic-reminder", targetSession: "lead@demo", state: "active", specYaml: spec("post", "app-team") },
    { jobId: "X1", policy: "periodic-reminder", targetSession: "lead@demo", state: "active", specYaml: spec("post", "app-team-2") },
    { jobId: "O1", policy: "periodic-reminder", targetSession: "other@demo", state: "active", specYaml: spec("post", "app-team") },
    { jobId: "S1", policy: "periodic-reminder", targetSession: "lead@demo", state: "stopped", specYaml: spec("team", "app-team") },
    { jobId: "N1", policy: "periodic-reminder", targetSession: "lead@demo", state: "active" }];
  const run = (args) => args[1] === "list" ? jobs : { job: { specYaml: spec("team", "app-team") } };
  assert.deepEqual(podReminders(run, { pod: "app-team", lead: "lead@demo" }), { post: ["P1"], team: ["T1", "N1"] }, "a spec the list leaves out is read with watchdog show");
  assert.equal(podReminders(() => { throw new Error("down"); }, { pod: "app-team", lead: "lead@demo" }), null);
});

test("a bad id or date is refused before it reaches a file name or pattern", { skip }, () => {
  const dir = tmp();
  assert.match(fileNext(dir, { kind: "post", date: DAY, slug: "a(b" }, "x", press).invalid[0], /lowercase letters/);
  assert.match(fileNext(dir, { kind: "post", date: "2030-02-30", slug: "ok" }, "x", press).invalid[0], /real date/);
  assert.equal(fs.readdirSync(dir).length, 0);
});

// What's waiting on a person comes from Studio's open Needs you items, each with its ref.
const ITEMS = { items: [
  { id: "a", title: "Can gift cards be refunded?", layer: "current", open: true, workstream: "payments", reference: { ref: "PAY-0007" }, from: { kind: "agent", address: "builder@demo" } },
  { id: "b", title: "Which supplier?", layer: "current", open: true, workstream: null, reference: { ref: "GEN-0003" }, from: { kind: "agent", address: "other@demo" } },
  { id: "c", title: "Done already", layer: "current", open: false, reference: { ref: "GEN-0001" }, from: { kind: "agent", address: "builder@demo" } },
  { id: "d", title: "Later", layer: "later", open: true, reference: { ref: "GEN-0002" }, from: { kind: "agent", address: "builder@demo" } },
  { id: "e", title: "No ref yet", layer: "current", open: true, reference: null, from: { kind: "agent", address: "builder@demo" } }] };

test("open Needs you items become links to their cards; a team's own asks become its post's waiting lines; the front page lists them all", { skip }, () => {
  const needs = needsOf(ITEMS, press);
  // Every open, current card: by its ref, and one Studio hasn't numbered yet by its own key (it's still waiting on the person).
  assert.deepEqual(needs.map((n) => [n.ref, n.link]), [["PAY-0007", "/needs?ref=PAY-0007"], ["GEN-0003", "/needs?ref=GEN-0003"], [null, "/needs?open=e"]]);
  assert.deepEqual(needs[0], { ref: "PAY-0007", key: "a", title: "Can gift cards be refunded?", workstream: "payments", asked: null, from: "builder@demo", link: "/needs?ref=PAY-0007" });
  const w = waitingLines(needs, ["builder@demo", "checker@demo"], new Date(`${DAY}T06:00:00Z`));
  assert.equal(w.length, 2); assert.deepEqual(w[0].links, [{ kind: "need", target: "PAY-0007", text: "Can gift cards be refunded?" }]);
  assert.deepEqual(w[1].links, [{ kind: "need", target: "/needs?open=e", text: "No ref yet" }], "an unnumbered card links by its key");
  // Written into a post, the line's marked words link to that card.
  const text = renderPost(draft({ lines: [{ ...w[0], what: "Payments needs [one call from Dana](mention:1): whether gift cards can be refunded." }] }), { press });
  const got = press.parsePiece(`${DAY}/posts/app-team.md`, text, null);
  assert.equal(got.ok, true, JSON.stringify(got.reasons)); assert.deepEqual(got.piece.needs, ["PAY-0007"]);
  assert.match(got.piece.body, /\[one call from Dana\]\(\/needs\?ref=PAY-0007\)/);
  const fp = draftFrontPage(tmp(), { date: DAY, author: "top@demo", timeZone: "UTC", open: needs }, press);
  assert.deepEqual(fp.needs.map((n) => [n.ref, n.title, n.link]), [["PAY-0007", "Can gift cards be refunded?", "/needs?ref=PAY-0007"], ["GEN-0003", "Which supplier?", "/needs?ref=GEN-0003"], [undefined, "No ref yet", "/needs?open=e"]]);
});

test("Studio is read over 127.0.0.1 with its own port as Host when there's no local socket", async () => {
  const seen = [];
  const srv = http.createServer((req, res) => { seen.push([req.url, req.headers.host]); res.end(JSON.stringify(ITEMS)); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  try {
    const d = await studioGet("/api/places/needs/items?layer=current", { port, socket: path.join(tmp(), "none.sock") });
    assert.equal(d.items.length, 5); assert.deepEqual(seen, [["/api/places/needs/items?layer=current", `127.0.0.1:${port}`]]);
  } finally { srv.close(); }
});

test("Studio is read on its own port, never first through the default socket another Studio on this machine may hold", async (t) => {
  // Two Studios for one user: this one (its config names a port and no socket) and another listening on the default socket path. Reading
  // the default socket first answered with the other Studio's Needs you: empty while this person's questions waited.
  const home = fs.mkdtempSync(path.join("/tmp", "pr-")), old = process.env.HOME;
  t.after(() => { process.env.HOME = old; fs.rmSync(home, { recursive: true, force: true }); });
  process.env.HOME = home; fs.mkdirSync(path.join(home, ".studio-ui"));
  const other = http.createServer((req, res) => res.end(JSON.stringify({ items: [] })));
  await new Promise((r) => other.listen(path.join(home, ".studio-ui", "local.sock"), r));
  const mine = http.createServer((req, res) => res.end(JSON.stringify(ITEMS)));
  await new Promise((r) => mine.listen(0, "127.0.0.1", r));
  t.after(() => { other.close(); mine.close(); });
  const port = mine.address().port;
  assert.equal((await studioGet("/api/places/needs/items?layer=current", { port })).items.length, 5, "its own port");
  assert.equal((await readNeeds(press ?? { NEED_REF: /^[A-Z]{2,4}-\d{1,6}$/ }, { port })).needs.length, 3);
  // The default socket is the way in only when the port can't be reached at all.
  const closed = http.createServer(); await new Promise((r) => closed.listen(0, "127.0.0.1", r)); const gone = closed.address().port; await new Promise((r) => closed.close(r));
  assert.deepEqual(await studioGet("/x", { port: gone }), { items: [] });
  // A socket the config names is this Studio's own, and is used first.
  const named = path.join(home, "mine.sock"), own = http.createServer((req, res) => res.end(JSON.stringify({ own: true })));
  await new Promise((r) => own.listen(named, r)); t.after(() => own.close());
  assert.deepEqual(await studioGet("/x", { port, socket: named }), { own: true });
});

test("Studio's 'not known' answer is never read as 'nothing waits on a person'", { skip }, () => {
  const r = needsResult({ known: false, why: "Several people use this Studio; choose who you are.", chooseWho: true }, press);
  assert.deepEqual(r.needs, []); assert.match(r.why, /couldn't say what's waiting on people: Several people/);
  assert.deepEqual(needsResult(ITEMS, press).needs.map((n) => n.ref), ["PAY-0007", "GEN-0003", null]); assert.equal(needsResult(ITEMS, press).why, undefined);
});

// Needs you is one team-wide read: one GET, every open item, whoever it's routed to.
test("one read of the team's whole Needs you, never a per-person loop; a 'not known' answer is said, never read as nothing waiting", { skip }, async () => {
  const seen = [];
  const r = await readNeeds(press, { port: 1, get: async (p, o) => { seen.push([p, o?.cookie ?? null]); return ITEMS; } });
  assert.deepEqual(r.needs.map((n) => n.ref), ["PAY-0007", "GEN-0003", null]); assert.equal(r.why, undefined);
  assert.deepEqual(seen, [["/api/places/needs/items?layer=current", null]], "one read, no person picked, no people list");
  const older = await readNeeds(press, { port: 1, get: async () => ({ known: false, why: "Choose who you're viewing as.", chooseWho: true }) });
  assert.deepEqual(older.needs, []); assert.match(older.why, /couldn't say what's waiting on people/, "an older Studio that still asks who's viewing: said, not nothing");
  await assert.rejects(readNeeds(press, { port: 1, get: async () => { throw new Error("Studio didn't answer in time"); } }), /didn't answer/, "a failed read is the caller's to say");
});

test("the front page's notes are its 24 hours': the day before's pieces since 07:00 in, one before it or after this morning's 07:00 out", { skip }, () => {
  const dir = tmp(), prev = "2030-01-13";
  const at = (iso) => ({ at: new Date(iso) });
  fileNext(dir, { kind: "post", date: prev, slug: "late-night" }, renderPost(draft({ date: prev, id: "late-night" }), { press, ...at(`${prev}T23:00:00Z`) }), press);
  fileNext(dir, { kind: "post", date: prev, slug: "dawn" }, renderPost(draft({ date: prev, id: "dawn" }), { press, ...at(`${prev}T05:00:00Z`) }), press);
  fileNext(dir, { kind: "post", date: prev, slug: "afternoon" }, renderPost(draft({ date: prev, id: "afternoon" }), { press, ...at(`${prev}T15:00:00Z`) }), press);
  fileNext(dir, { kind: "post", date: DAY, slug: "early" }, renderPost(draft({ id: "early" }), { press, ...at(`${DAY}T05:00:00Z`) }), press);
  fileNext(dir, { kind: "post", date: DAY, slug: "evening" }, renderPost(draft({ id: "evening" }), { press, ...at(`${DAY}T21:05:00Z`) }), press);
  const d = draftFrontPage(dir, { date: DAY, author: "top@demo", timeZone: "UTC" }, press);
  assert.equal(d.band.words, "SINCE YESTERDAY MORNING · 24 hours · Sun 07:00 to Mon 07:00");
  assert.deepEqual(d.otherPosts.map((p) => [p.date, p.id]), [[prev, "afternoon"], [prev, "late-night"], [DAY, "early"]], "the band's pieces, from both folders; the day before's 05:00 is before its cutoff");
  assert.equal(d.otherPosts[1].link, `/home/${prev}/posts/late-night`, "the day before's piece is linked in its own folder");
  assert.match(d.header, /"drewOn":\["early"\]/, "drewOn names only today's (press.mjs)");
  assert.match(d.later, /1 piece/);
  assert.match(d.later, /after \w{3} 07:00\)/, "the owner's time, not a UTC instant");
  // A journal that drew on last night's post names it <that day>/<id> (where Studio reads that): the post is used, not left over.
  if (typeof press.dayBeforeId === "function") {
    fs.mkdirSync(path.join(dir, DAY, "journals"), { recursive: true });
    const h = { kind: "journal", date: DAY, author: "lead@demo", workstream: "launch", title: "Launch moved", drewOn: ["early", `${prev}/late-night`], at: `${DAY}T06:00:00Z` };
    fs.writeFileSync(path.join(dir, DAY, "journals", "launch.html"), `<!doctype html><html><head><script type="application/openrig-press+json">${JSON.stringify(h)}</script></head><body><p>Launch moved.</p></body></html>`);
    const d2 = draftFrontPage(dir, { date: DAY, author: "top@demo", timeZone: "UTC" }, press);
    assert.deepEqual(d2.journals.map((j) => j.workstream ?? j.id), ["launch"]);
    assert.deepEqual(d2.otherPosts.map((p) => [p.date, p.id]), [[prev, "afternoon"]], "last night's post the journal drew on isn't left over");
  }
});

test("the owner's time zone: --tz, then Studio's owner.timeZone, then the environment, then the machine; the day follows it", () => {
  assert.equal(zoneOf({ tz: "Asia/Tokyo" }, { timeZone: "Europe/London" }, {}), "Asia/Tokyo");
  assert.equal(zoneOf({}, { timeZone: "Europe/London" }, { OPENRIG_OWNER_TZ: "Asia/Tokyo" }), "Europe/London");
  assert.equal(zoneOf({ tz: "Not/AZone" }, { timeZone: null }, { OPENRIG_OWNER_TZ: "Asia/Tokyo" }), "Asia/Tokyo", "an unknown zone is skipped, never used");
  assert.equal(dayIn("America/Los_Angeles", new Date("2030-01-14T05:00:00Z")), "2030-01-13", "05:00 UTC is still the evening before in Los Angeles");
  assert.equal(dayIn("Asia/Tokyo", new Date("2030-01-14T20:00:00Z")), "2030-01-15");
});

// With no owner.timeZone in Studio's config, Studio keeps the zone a person's browser reported in its owner record; the skill reads the
// same record in the same order, so its day folders and reminders follow the day Home shows.
test("the owner's zone a browser recorded in Studio: read after the config's own, from the record Studio itself writes", async (t) => {
  const { configOf, recordedZoneOf, OWNER_RECORD, foldersOf, hostCwd } = await import("../../daemon/assets/plugins/openrig-core/skills/digests/scripts/digests.mjs");
  const { FILES, createStore } = await import("../server/places/lib/store.mjs");
  const { recordOwnerZone, zoneOf: studioZone } = await import("../server/places/lib/owner-zone.mjs");
  assert.equal(OWNER_RECORD, FILES.owner, "one name for the record: Studio's");
  const home = tmp(); t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dataDir = path.join(home, "studio", "data", "studio-ui"); fs.mkdirSync(dataDir, { recursive: true });
  const store = createStore(dataDir, { lease: () => ({ writer: true, owns: () => true, release() {} }) });
  const cfgFile = (c) => { const f = path.join(home, `cfg-${Math.random().toString(36).slice(2)}.json`); fs.writeFileSync(f, JSON.stringify(c)); return f; };
  assert.equal(configOf(cfgFile({ dataDir })).timeZone, null, "nothing recorded: none");
  assert.equal(recordedZoneOf(dataDir), null);
  assert.equal((await recordOwnerZone({ dataDir, owner: {} }, store, "America/Los_Angeles")).recorded, true);
  assert.equal(recordedZoneOf(dataDir), "America/Los_Angeles");
  assert.equal(configOf(cfgFile({ dataDir })).timeZone, "America/Los_Angeles", "dataDir names the folder");
  assert.equal(configOf(cfgFile({ studioDir: path.join(home, "studio") })).timeZone, "America/Los_Angeles", "or the Studio folder does, as Studio's host reads it");
  assert.equal(configOf(cfgFile({ dataDir, owner: { timeZone: "Asia/Tokyo" } })).timeZone, "Asia/Tokyo", "the config's own zone wins");
  assert.equal(studioZone({ dataDir, owner: {} }), configOf(cfgFile({ dataDir })).timeZone, "Studio and the skill agree");
  assert.equal(zoneOf({ tz: "Europe/Paris" }, configOf(cfgFile({ dataDir })), {}), "Europe/Paris", "--tz still comes first");
  assert.equal(zoneOf({}, configOf(cfgFile({ dataDir })), { OPENRIG_OWNER_TZ: "Asia/Tokyo" }), "America/Los_Angeles", "the recorded zone before the environment's");
  // A relative folder is the host's: resolved against the host's working folder (host.mjs resolves it so), never this script's own folder,
  // which could read another Studio's owner record (CodeRabbit on #5166). The host's folder unknown: unknown, so no recorded zone.
  const rel = path.relative(home, dataDir);
  assert.equal(configOf(cfgFile({ dataDir: rel }), os.homedir(), home).timeZone, "America/Los_Angeles", "against the host's folder");
  assert.equal(configOf(cfgFile({ studioDir: "studio" }), os.homedir(), home).timeZone, "America/Los_Angeles", "a relative Studio folder too");
  assert.equal(configOf(cfgFile({ dataDir: rel }), os.homedir(), path.join(home, "other")).timeZone, null, "another host's folder: its own record");
  assert.equal(configOf(cfgFile({ dataDir: rel })).timeZone, null, "the host's folder unknown: never this script's folder");
  assert.equal(foldersOf(null, cfgFile({ dataDir: rel }), {}, os.homedir(), home).data, dataDir, "the data folder the same way");
  assert.equal(foldersOf(null, cfgFile({ dataDir: rel })).data, null);
  assert.equal(foldersOf(null, cfgFile({ dataDir })).data, dataDir, "an absolute one needs no host folder");
  assert.equal(hostCwd({ pid: "7" }, (pid) => (pid === "7" ? home : null)), home, "the running host's folder, by its pid");
  assert.equal(hostCwd({ dir: "/a", config: "/a/c.json" }), null, "named by flags or the environment, with no host found: unknown");
  for (const bad of ["{not json", JSON.stringify({ timeZone: "Mars/Olympus" }), JSON.stringify({ schema: "something.else", timeZone: "Europe/Paris" })]) {
    fs.writeFileSync(path.join(dataDir, OWNER_RECORD), bad);
    assert.equal(configOf(cfgFile({ dataDir })).timeZone, null, bad);
  }
  store.close();
});

test("a page painted light with no dark version isn't written (it reads white in a dark Studio); no colours, or both, is", { skip }, () => {
  const dir = tmp(), head = { kind: "front-page", date: DAY, author: "lead@demo", title: "Today" };
  const story = '<p data-band>SINCE YESTERDAY MORNING</p><article data-story data-title="Today" data-summary="Words."><h2>Today</h2><p>Words.</p></article>';
  // A lead's page painted white on <html>, with nothing for dark.
  const white = page(head, story).replace("<html>", '<html style="background:#fff;color:#1a1a1a">');
  assert.ok(white.includes('style="background:#fff'), "the fixture paints the page");
  const bad = filePage(dir, white, "front-page", press);
  assert.deepEqual(bad.invalid, [COLOUR_WORDS.gap("#fff")]); assert.equal(fs.existsSync(path.join(dir, DAY)), false, "nothing written");
  // No colours: filed. Both: filed.
  assert.ok(filePage(dir, page(head, story), "front-page", press).file, "no page colours");
  const both = page({ ...head, title: "Today again" }, `<style>:root{color-scheme:light dark}body{background:#fff;color:#111}@media (prefers-color-scheme: dark){body{background:#111;color:#eee}}</style>${story}`);
  assert.ok(filePage(dir, both, "front-page", press).file, "light and dark");
  // A journal is checked the same way; a dark or unparsed background isn't light.
  assert.match(filePage(dir, page({ kind: "journal", date: DAY, author: "l@demo", workstream: "launch", title: "Launch" }, `<style>body{background-color:white}</style>${story}`), "journal", press).invalid[0], /light background \(white\)/);
  for (const ok of ["<style>body{background:#111}</style>", "<style>.b{background:url(x.png) no-repeat}</style>", "<p>plain</p>"]) assert.deepEqual(colourGaps(ok), [], ok);
  assert.equal(colourGaps('<div style="background: rgb(250, 250, 250)">').length, 1);
  // Colours through the page's own custom properties, as most written pages set them.
  assert.deepEqual(colourGaps("<style>:root{--bg:#fff;--ink:#1a1a1a} body{background:var(--bg);color:var(--ink)}</style>"), [COLOUR_WORDS.gap("#fff")]);
  assert.deepEqual(colourGaps("<style>.x{background:var(--missing, #fafafa)}</style>"), [COLOUR_WORDS.gap("#fafafa")], "a fallback counts");
  // Dark text with no background of its own: dark on dark in a dark Studio. An accent (a blue link) is left alone.
  assert.deepEqual(colourGaps("<style>body{color:#222}</style>"), [COLOUR_WORDS.ink("#222")]);
  assert.deepEqual(colourGaps("<style>:root{--ink:#111}body{color:var(--ink)}</style>"), [COLOUR_WORDS.ink("#111")]);
  for (const ok of ["<style>a{color:#2563eb}</style>", "<style>.btn{border-color:#111}</style>", "<style>body{color:#222}@media (prefers-color-scheme: dark){body{color:#ddd}}</style>"]) assert.deepEqual(colourGaps(ok), [], ok);
  // The writers are told before they write: the front page's and the journal's notes carry the rule.
  assert.ok(draftFrontPage(dir, { date: DAY, author: "lead@demo", timeZone: "UTC" }, press).note.includes(COLOUR_WORDS.rule));
  assert.ok(draftJournal(dir, { workstream: "launch", date: DAY, author: "l@demo", until: Date.parse(`${DAY}T06:15:00Z`) }, press).note.includes(COLOUR_WORDS.rule));
});

// The starter front page (templates/): the default a writer fills. Every front page, starter or its own, works in light and dark, keeps
// its band and marks its stories (or its quiet line); a starter part left unfilled is refused.
test("the starter front page: the draft hands it over with its header and band in; filled, it's written; a page of one's own by the same rules is too", { skip: skip || (press && !press.storyMarks && "needs a Studio with story marks") }, () => {
  const dir = tmp();
  // A busy morning: a post in the band, so the busy starter.
  fileNext(dir, { kind: "post", date: DAY, slug: "app-team" }, renderPost(draft(), { press, at: new Date(`${DAY}T05:00:00Z`) }), press);
  const d = draftFrontPage(dir, { date: DAY, author: "top-lead@demo", timeZone: "America/Los_Angeles" }, press);
  assert.ok(d.page.indexOf(d.header) > 0 && d.page.indexOf(d.header) < d.page.indexOf("</head>"), "the header in the head"); assert.ok(d.page.includes(d.band.words.replace(/&/g, "&amp;")), "the band's words in");
  assert.match(d.page, new RegExp(`<p class="dateline">${new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }).format(new Date(`${DAY}T12:00:00Z`))} · written by top-lead</p>`), "the day and its writer");
  assert.ok(!/<!--(header|band|dateline)-->/.test(d.page), "every slot the draft knows is filled");
  assert.ok(d.page.includes("data-story") && !d.page.includes("data-quiet"), "the busy starter"); assert.ok(d.note.includes(FRONT_NOTES.startPage));
  assert.deepEqual(colourGaps(d.page), [], "it works in light and dark");
  // Both starters paint the page for both schemes: their colours, and a dark version of them.
  for (const t of ["front-page.html", "front-page-quiet.html"]) {
    const html = fs.readFileSync(new URL(`../../daemon/assets/plugins/openrig-core/skills/digests/templates/${t}`, import.meta.url), "utf8");
    assert.match(html, /color-scheme:\s*light dark/, t);
    assert.match(html, /@media \(prefers-color-scheme: dark\)\s*\{\s*:root\s*\{[^}]*--paper:[^}]*--ink:/, `${t}: a dark version of its colours`);
    assert.match(html, /html, body \{[^}]*background: var\(--paper\);[^}]*color: var\(--ink\);[^}]*\}/, `${t}: the whole page coloured`);
  }
  // As handed over, it's refused: its parts aren't filled yet.
  assert.match(filePage(dir, d.page, "front-page", press).invalid[0], /starter part marked data-fill/);
  // Filled: a title and summary in the header, the day's words in every part, each data-fill removed (the At risk line and the foot deleted).
  const words = { "The Harbor Morning": "The Corner Morning", "New booking is live": "Checkout is live",
    "Opening-hours questions halved": "Receipts work", "Four cafés on Monday": "Two shops on Monday",
    "Putting the opening hours at the top of the FAQ": "Moving the receipts", "The menu page loads in half the time": "Docs moved on", "Nightly backups ran clean": "Backups are fine",
    "The spring menu is ready": "The menu shipped", "the soup of the day": "a menu choice", "ND-0001": "ND-0101", "ND-0002": "ND-0102", "the last photo": "the photo" };
  let filled = d.page.replace('"title":""', '"title":"Checkout is live"').replace('"summary":""', '"summary":"Payments shipped the new checkout."')
    .replace(/<p class="risk"[^]*?<\/p>/, "").replace(/<p class="foot"[^]*?<\/p>/, "").replaceAll(" data-fill", "");
  // Only the data-fill marks gone, the sample's words still in: refused, naming them.
  const half = filePage(tmp(), filled, "front-page", press);
  assert.match(half.invalid[0], /still has the starter's words \("The Harbor Morning", "New booking is live in all 12 cafés"/);
  for (const [from, to] of Object.entries(words)) filled = filled.replaceAll(from, to);
  const got = filePage(dir, filled, "front-page", press);
  assert.ok(got.file, (got.invalid ?? []).join(" | ")); assert.deepEqual(got.cards, { stories: 3, briefs: 3, lead: true, band: true });
  // A quiet morning: the quiet starter, its quiet line marked; with its one optional line deleted, it's written.
  const qdir = tmp(), q = draftFrontPage(qdir, { date: DAY, author: "top-lead@demo", timeZone: "UTC" }, press);
  assert.ok(q.quiet && q.page.includes("data-quiet") && !q.page.includes("data-story"), "the quiet starter");
  // Its masthead named; its optional lines (what waits, when work picks up) deleted on a morning with neither.
  const quiet = q.page.replace('"title":""', '"title":"A quiet day"').replace('<p class="plate" data-fill>The Harbor Morning</p>', '<p class="plate">The Corner Morning</p>')
    .replace(/<p data-fill>[^]*?<\/p>/g, "").replace(/<ul data-fill>[^]*?<\/ul>/, "");
  const qgot = filePage(qdir, quiet, "front-page", press);
  assert.ok(qgot.file, (qgot.invalid ?? []).join(" | ")); assert.deepEqual(qgot.cards, { stories: 0, briefs: 0, lead: false, band: true });
  // A page of one's own, by the same rules: its own look, light and dark, band and a story marked.
  const own = page({ kind: "front-page", date: DAY, author: "top-lead@demo", title: "My own page" }, `<style>:root{color-scheme:light dark}html,body{background:#eef4ff;color:#102040}@media (prefers-color-scheme: dark){html,body{background:#0b1220;color:#dde6f5}}</style>
<p data-band>SINCE YESTERDAY MORNING</p><article data-story data-title="Checkout is live" data-summary="Payments shipped it."><h2>Checkout is live</h2></article>`);
  assert.ok(filePage(tmp(), own, "front-page", press).file, "a page of one's own by the rules");
  // The controls: its own page painted light with no dark version; with no band; with no story marked; a starter part left in.
  const light = own.replace(/@media[^]*?\}\}/, "");
  assert.match(filePage(tmp(), light, "front-page", press).invalid[0], /light background/);
  assert.match(filePage(tmp(), own.replace(" data-band", ""), "front-page", press).invalid[0], /no band/);
  assert.match(filePage(tmp(), own.replace(" data-story", ""), "front-page", press).invalid[0], /no story is marked/);
  assert.match(filePage(tmp(), own.replace("<h2>", "<h2 data-fill>"), "front-page", press).invalid[0], /data-fill/);
  // A page already written today: no starter is handed over (a correction starts from the page itself).
  assert.equal(draftFrontPage(dir, { date: DAY, author: "top-lead@demo", timeZone: "America/Los_Angeles" }, press).page, undefined);
  // The starter's words, one of each kind left in a page of one's own: an attribute Cards reads, the kicker, a placeholder Needs you link.
  for (const [left, want] of [[own.replace('data-summary="Payments shipped it."', 'data-summary="Nightly backups ran clean"'), "Nightly backups ran clean"],
    [own.replace("<h2>Checkout is live</h2>", '<p class="plate">The Harbor Morning</p><h2>Checkout is live</h2>'), "The Harbor Morning"],
    [own.replace("</article>", '<p><a href="/needs?ref=ND-0001">a decision</a></p></article>'), "ND-0001"]]) assert.match(filePage(tmp(), left, "front-page", press).invalid[0], new RegExp(`"${want.replace(/[.]/g, "\\.")}"`), want);
  // A real page that happens to use the sample's plain words (a spring menu, a 15-minute slot, the last photo) is written: only whole
  // sample sentences are refused.
  assert.ok(filePage(tmp(), own.replace("<h2>Checkout is live</h2>", "<h2>The spring menu is ready</h2><p>15-minute slots wait on the last photo.</p>"), "front-page", press).file);
  // Every starter word is in a template (the list and the templates move together), and the templates' placeholders are all listed.
  const both = ["front-page.html", "front-page-quiet.html"].map((t) => fs.readFileSync(new URL(`../../daemon/assets/plugins/openrig-core/skills/digests/templates/${t}`, import.meta.url), "utf8")).join("\n");
  for (const w of STARTER_WORDS) assert.ok(both.includes(w), w);
  assert.deepEqual(starterWords("<p>A real page.</p>"), []);
  // The template parts: data-fill is found only as an attribute.
  assert.equal(unfilled('<p>the words data-fill</p>'), false); assert.equal(unfilled('<li data-brief data-fill>x</li>'), true);
  assert.equal(startPage({ quiet: true, header: "<h>", bandWords: "A & B" }).includes("A &amp; B"), true);
  assert.ok(startPage({ quiet: true, header: "<h>$& $'</h>", bandWords: "b" }).includes("<h>$& $'</h>"), "a header is put in as written");
});


// ---- posts across workstreams: a post lists each workstream it tells, a section each, and each journal takes its own ----
const STREAMS = [{ id: "payments", name: "Payments and refunds" }, { id: "launch", name: "Launch and the website" }];
const multiStudio = press && press.LIMITS?.workstreams ? false : "needs a Studio whose posts may list workstreams (OPENRIG_STUDIO_UI_DIR)";
test("a post across workstreams lists them all and tells each under its name; one workstream stays a plain post", { skip: multiStudio }, () => {
  const lines = [{ who: "a@yard", workstream: "payments", what: "Moved two seats." }, { who: "b@yard", workstream: "launch", what: "Opened signups." }, { who: "c@yard", what: "Tidied notes." }];
  const md = renderPost(draft({ lines }), { press, at: new Date(`${DAY}T05:00:00Z`), streams: STREAMS });
  assert.match(md, /^workstream: \["payments", "launch"\]$/m);
  assert.match(md, /## Payments and refunds\n- Moved two seats\.\n\n## Launch and the website\n- Opened signups\.\n\n## Other work\n- Tidied notes\./);
  const one = renderPost(draft({ lines: [lines[0]] }), { press, streams: STREAMS });
  assert.match(one, /^workstream: payments$/m); assert.doesNotMatch(one, /##/);
  const dir = tmp();
  assert.ok(fileNext(dir, { kind: "post", date: DAY, slug: "rig-yard" }, md, press).file, "Studio reads the list");
  const j = draftJournal(dir, { workstream: "launch", date: DAY, author: "l@demo", until: Date.parse(`${DAY}T06:15:00Z`), streams: STREAMS }, press);
  assert.deepEqual(j.posts.map((p) => [p.id, p.section]), [["rig-yard", "- Opened signups."]], "the journal takes its own section only");
  assert.deepEqual(draftJournal(dir, { workstream: "brand", date: DAY, author: "l@demo", until: Date.parse(`${DAY}T06:15:00Z`), streams: STREAMS }, press).posts, []);
});

test("sectionOf and nameOf: a section up to the next heading; a name from the registry, else the id in words", () => {
  assert.equal(sectionOf("## A\n- one\n\n## B\n- two", "B"), "- two");
  assert.equal(sectionOf("## A\n- one", "C"), null);
  assert.equal(nameOf("payments", STREAMS), "Payments and refunds"); assert.equal(nameOf("gift-cards", null), "Gift cards");
});

test("workstream verbs: the body has only what's given, lists from commas, the agent as who asked; a code from the name, never one in use", () => {
  assert.deepEqual(workstreamBody("payments", { name: "Payments and refunds", lead: "pay-lead@yard", rigs: "yard, shop", missions: "" }, "advisor-lead@kernel"),
    { id: "payments", name: "Payments and refunds", coordinator: "pay-lead@yard", rigs: ["yard", "shop"], missions: [], by: "advisor-lead@kernel" });
  assert.deepEqual(workstreamBody("x", { lead: "" }), { id: "x", coordinator: null });
  assert.equal(codeFor("Payments and refunds", []), "PAR"); assert.equal(codeFor("Payments and refunds", ["PAR"]), "PAY"); assert.equal(codeFor("General", ["GEN"]), "GENE");
});

test("studioPost writes as this machine's own page (Origin, JSON) and hands back Studio's answer, its why included", async () => {
  let seen = null;
  const srv = http.createServer((req, res) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => { seen = { origin: req.headers.origin, type: req.headers["content-type"], body: JSON.parse(b) }; res.writeHead(409, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: false, why: "The code PAR is already used." })); }); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  const r = await studioPost("/api/places/needs/workstreams", { id: "payments" }, { port, socket: "/nonexistent.sock" });
  srv.close();
  assert.deepEqual([r.status, r.body.why], [409, "The code PAR is already used."]);
  assert.deepEqual(seen, { origin: `http://127.0.0.1:${port}`, type: "application/json", body: { id: "payments" } });
});


// A write whose socket accepted it but didn't answer in time may already have been made: it isn't sent again by the port. A read is.
test("studioPost never resends a write that timed out on the named socket; studioGet falls back to the port", async (t) => {
  const home = tmp(), named = path.join(home, "slow.sock"), hits = [];
  const slow = http.createServer(() => { /* accepts, never answers */ });
  await new Promise((r) => slow.listen(named, r));
  const viaPort = http.createServer((req, res) => { hits.push(req.method); res.end(JSON.stringify({ ok: true })); });
  await new Promise((r) => viaPort.listen(0, "127.0.0.1", r));
  t.after(() => { slow.closeAllConnections?.(); slow.close(); viaPort.close(); });
  const port = viaPort.address().port;
  await assert.rejects(studioPost("/api/places/needs/workstreams", { id: "payments" }, { port, socket: named, timeoutMs: 200 }));
  assert.deepEqual(hits, [], "the write isn't sent a second time by the port");
  assert.deepEqual(await studioGet("/x", { port, socket: named, timeoutMs: 200 }), { ok: true }, "a read is safe to repeat");
  assert.deepEqual(hits, ["GET"]);
});

test("a post's sections: only for the workstreams its header lists (12), the rest with Other work; one workstream plus Other work is split too", { skip: multiStudio }, () => {
  const many = Array.from({ length: 13 }, (_, i) => ({ who: "a@yard", workstream: `ws-${i + 1}`, what: `Did ${i + 1}.` }));
  const md = renderPost(draft({ lines: many }), { press, streams: [] });
  assert.equal((md.match(/^## /gm) ?? []).length, 13, "12 workstream sections and Other work");
  assert.match(md, /## Other work\n- Did 13\./, "the 13th, which the header can't list, is told under Other work");
  const dir = tmp();
  fileNext(dir, { kind: "post", date: DAY, slug: "mixed" }, renderPost(draft({ id: "mixed", lines: [{ who: "a@yard", workstream: "launch", what: "Opened signups." }, { who: "a@yard", what: "Tidied notes." }] }), { press, at: new Date(`${DAY}T05:00:00Z`), streams: STREAMS }), press);
  const j = draftJournal(dir, { workstream: "launch", date: DAY, author: "l@demo", until: Date.parse(`${DAY}T06:15:00Z`), streams: STREAMS }, press);
  assert.deepEqual(j.posts.map((p) => p.section), ["- Opened signups."], "one workstream plus Other work: this journal's section only");
});


test("asking again to add a workstream that exists sends its own code, so Studio answers it as nothing changed; a new one skips retired codes", async () => {
  const sent = [], said = [];
  const get = async () => ({ streams: [{ id: "ops", name: "Ops", code: "OPS" }], retiredCodes: ["DOC"] });
  const post = async (_route, body) => { sent.push(body); return { status: 200, body: { ok: true, stream: { ...body, coordinator: null } } }; };
  const o = { flags: { name: "Ops" }, cfg: { port: 1 }, say: (x) => said.push(x), post, get, me: () => "advisor-lead@kernel" };
  await workstreamVerb("add", "ops", o);
  await workstreamVerb("add", "docs", { ...o, flags: { name: "Docs" } });
  assert.deepEqual(sent.map((b) => [b.id, b.code, b.by]), [["ops", "OPS", "advisor-lead@kernel"], ["docs", "DOCS", "advisor-lead@kernel"]]);
  assert.match(said[0], /Set up the Ops workstream \(ops, OPS\)/);
});

test("one journal per workstream in the front page's notes: today's, never the day before's late correction that falls in today's band", { skip }, () => {
  const dir = tmp(), today = "2030-01-15", J = (date, at, title) => page({ kind: "journal", date, author: "core-lead@demo", workstream: "core", title, summary: title, at });
  // Yesterday's journal, corrected one minute after yesterday's page closed (07:00 in Los Angeles is 15:00Z): inside today's band.
  assert.ok(filePage(dir, J(DAY, `${DAY}T14:00:00Z`, "Core: all clear"), "journal", press).file);
  assert.ok(filePage(dir, J(DAY, `${DAY}T15:01:00Z`, "Core: all clear, corrected"), "journal", press).file);
  assert.ok(filePage(dir, J(today, `${today}T14:50:00Z`, "Core: one warning"), "journal", press).file);
  const fp = draftFrontPage(dir, { date: today, author: "top@demo", timeZone: "America/Los_Angeles", until: Date.parse(`${today}T15:00:00Z`) }, press);
  assert.deepEqual(fp.journals.map((j) => [j.id, j.date, j.title]), [["core", today, "Core: one warning"]], "today's journal for the core desk, with today's link");
  // With no journal today, the late correction is still news on today's page.
  const lone = tmp();
  assert.ok(filePage(lone, J(DAY, `${DAY}T15:01:00Z`, "Core: all clear, corrected"), "journal", press).file);
  assert.deepEqual(draftFrontPage(lone, { date: today, author: "top@demo", timeZone: "America/Los_Angeles", until: Date.parse(`${today}T15:00:00Z`) }, press).journals.map((j) => [j.id, j.date]), [["core", DAY]]);
});

test("a journal corrected just after the page's time still has its desk: the newest version written within the band, never none", { skip }, () => {
  const dir = tmp(), today = "2030-01-15", J = (at, title) => page({ kind: "journal", date: today, author: "core-lead@demo", workstream: "core", title, summary: title, at });
  // core.html at 06:01 in Los Angeles, its correction core.r2.html at 07:00:30, just after the page's 07:00 (15:00Z): the page drafted at 07:00
  // read only the newest version, found it outside its band, and left core out altogether.
  assert.ok(filePage(dir, J(`${today}T14:01:00Z`, "Core: one warning"), "journal", press).file);
  assert.match(filePage(dir, J(`${today}T15:00:30Z`, "Core: one warning, corrected"), "journal", press).file, /core\.r2\.html$/);
  const fp = draftFrontPage(dir, { date: today, author: "top@demo", timeZone: "America/Los_Angeles", until: Date.parse(`${today}T15:00:00Z`) }, press);
  assert.deepEqual(fp.journals.map((j) => [j.id, j.title]), [["core", "Core: one warning"]], "the version within the band");
  // Drafted after the correction, the correction is the one.
  const later = draftFrontPage(dir, { date: today, author: "top@demo", timeZone: "America/Los_Angeles", until: Date.parse(`${today}T15:05:00Z`) }, press);
  assert.deepEqual(later.journals.map((j) => [j.id, j.title]), [["core", "Core: one warning, corrected"]]);
});

test("the notes keep a Needs you ref that only the day before's in-band correction links, answered since: refs from every journal in the band", { skip }, () => {
  const dir = tmp(), today = "2030-01-15";
  const J = (date, at, title, needs = []) => page({ kind: "journal", date, author: "core-lead@demo", workstream: "core", title, summary: title, at, ...(needs.length ? { needs } : {}) },
    needs.length ? `<article data-story><h2>Story</h2><p>Waiting on <a href="/needs?ref=${needs[0]}">the pricing call</a>.</p></article>` : undefined);
  // Yesterday's journal corrected just after its own page closed (in today's band), linking a Needs you card that's been answered since.
  assert.ok(filePage(dir, J(DAY, `${DAY}T14:00:00Z`, "Core: all clear"), "journal", press).file);
  assert.ok(filePage(dir, J(DAY, `${DAY}T15:01:00Z`, "Core: all clear, corrected", ["ND-0141"]), "journal", press).file);
  assert.ok(filePage(dir, J(today, `${today}T14:50:00Z`, "Core: one warning"), "journal", press).file);
  const fp = draftFrontPage(dir, { date: today, author: "top@demo", timeZone: "America/Los_Angeles", open: [], until: Date.parse(`${today}T15:00:00Z`) }, press);
  assert.deepEqual(fp.journals.map((j) => [j.id, j.date]), [["core", today]], "today's journal is the one shown");
  assert.deepEqual(fp.needs.map((n) => n.ref), ["ND-0141"], "the correction's ref still reaches the notes, though it isn't open");
});

test("a post only the day before's set-aside correction drew on is still another post: the used posts come from the journals the notes show", { skip }, () => {
  const dir = tmp(), today = "2030-01-15";
  const J = (date, at, title, drewOn) => page({ kind: "journal", date, author: "core-lead@demo", workstream: "core", title, summary: title, at, drewOn });
  const post = (d) => fileNext(d, { kind: "post", date: DAY, slug: "app-team" }, renderPost(draft(), { press, at: new Date(`${DAY}T15:30:00Z`) }), press);
  // Yesterday's page closed at 15:00Z (07:00 in Los Angeles). A post filed after it, and yesterday's journal corrected after that, drawing on
  // it: both fall in today's band. Today's journal starts after that correction, so it never reads the post.
  post(dir);
  assert.ok(filePage(dir, J(DAY, `${DAY}T14:00:00Z`, "Core: all clear", []), "journal", press).file);
  assert.ok(filePage(dir, J(DAY, `${DAY}T16:00:00Z`, "Core: all clear, corrected", ["app-team"]), "journal", press).file);
  assert.ok(filePage(dir, J(today, `${today}T14:50:00Z`, "Core: one warning", []), "journal", press).file);
  const fp = draftFrontPage(dir, { date: today, author: "top@demo", timeZone: "America/Los_Angeles", until: Date.parse(`${today}T15:00:00Z`) }, press);
  assert.deepEqual(fp.journals.map((j) => [j.id, j.date]), [["core", today]], "one journal for the core desk: today's");
  assert.deepEqual(fp.otherPosts.map((p) => [p.date, p.id]), [[DAY, "app-team"]], "the post the set-aside correction told is told here, or nowhere");
  // Today's journal drawing on it (as <that day>/<id>, where Studio reads that) tells it, so it isn't repeated.
  if (typeof press.dayBeforeId !== "function") return;
  const told = tmp();
  post(told);
  assert.ok(filePage(told, J(DAY, `${DAY}T16:00:00Z`, "Core: all clear, corrected", ["app-team"]), "journal", press).file);
  assert.ok(filePage(told, J(today, `${today}T14:50:00Z`, "Core: one warning", [`${DAY}/app-team`]), "journal", press).file);
  assert.deepEqual(draftFrontPage(told, { date: today, author: "top@demo", timeZone: "America/Los_Angeles", until: Date.parse(`${today}T15:00:00Z`) }, press).otherPosts, []);
});
