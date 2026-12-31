// The Press (Home): the file format and its validator (press.mjs), the reader and the day spine (press-read.mjs), Home's routes (the
// spine, one piece, the sandboxed frame) and the page's markup. Invented cafés, seats and days only; no real daemon.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parsePiece, parsePath, htmlHeader, frontMatter, checkHeader, pressDir, pieceLink, MAX_BYTES, LIMITS, FIELDS, MEDIA_TYPE } from "../server/places/lib/press.mjs";
import { readPress, readDay, buildDay, foldDays, dayLabel, openingOf, frameHtml, FRAME_CSP, FRAME_SANDBOX as SERVER_SANDBOX, _resetPressCache } from "../server/places/lib/press-read.mjs";
import { handle as home } from "../server/places/home.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";
import pressPlace, { spineTpl, drillTpl, barTpl, notesTpl, postTpl, authorName, frameTpl, brokenTpl, parseRoute, routeHref, homeHref, madeAt, dayOpening, PWORDS, FRAME_SANDBOX, _resetHome } from "../web/places/home/index.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, "fixtures", "press");
const WELCOME = path.join(HERE, "fixtures", "press-welcome");
const cfgOf = (root, extra = {}) => ({ roots: { work: root }, ...extra });
const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "press-")); dirs.push(d); return d; };
test.afterEach(() => { _closeStores(); _resetAgents(); _resetPressCache(); _resetHome(); });
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

// ---- the format ----
const page = (h, body = "<p>Hi</p>") => `<!doctype html><html><head><script type="${MEDIA_TYPE}">${JSON.stringify(h)}</script></head><body>${body}</body></html>`;
const post = (lines, body = "Text.") => `---\n${lines.join("\n")}\n---\n${body}\n`;
const J = { kind: "journal", date: "2026-12-03", author: "booking-lead@harbor", title: "Fewer steps", workstream: "booking" };
const P = ["kind: post", "date: 2026-12-03", "author: checkout-lead@harbor", "title: Checkout"];
const why = (p, text, stat) => { const r = parsePiece(p, text, stat); return r.ok ? [] : r.reasons; };

test("the folder: press/ beside Home's editions folder; the default is <first Files root>/project/press", () => {
  assert.deepEqual(pressDir({ roots: { work: "/w", other: "/o" } }), { dir: path.join("/w", "project", "press"), root: "work", path: "project/press" });
  assert.deepEqual(pressDir({ roots: { work: "/w" }, home: { editions: { root: "work", path: "team/briefings" } } }).path, "team/press");
  assert.deepEqual(pressDir({ roots: { work: "/w" }, home: { editions: { root: "work", path: "notes" } } }).path, "notes/press");
  assert.ok(pressDir({ roots: {} }).why);
  assert.ok(pressDir({ roots: { work: "/w" }, home: { editions: { path: "../x" } } }).why, "not a plain path");
});

test("the paths: front-page.html, journals/<workstream>.html, posts/<id>.md, .rN corrections from 2; each wrong place says why", () => {
  assert.deepEqual(parsePath("/any/root/press/2026-12-03/front-page.html"), { ok: true, date: "2026-12-03", kind: "front-page", slug: null, rev: 1, ext: "html", rel: "2026-12-03/front-page.html", file: "front-page.html" });
  assert.equal(parsePath("2026-12-03/front-page.r3.html").rev, 3);
  assert.equal(parsePath("2026-12-03/journals/booking.r2.html").slug, "booking");
  assert.equal(parsePath("2026-12-03/posts/checkout.md").kind, "post");
  const r = (p) => parsePath(p).reasons ?? [];
  assert.match(r("2026-13-45/front-page.html").join(), /day folder/);
  assert.match(r("2026-12-03/front-page.r1.html").join(), /starts at \.r2/);
  assert.match(r("2026-12-03/cover.html").join(), /only file directly in a day folder is front-page\.html/);
  assert.match(r("2026-12-03/journals/booking.md").join(), /a journal is an \.html file/);
  assert.match(r("2026-12-03/posts/checkout.html").join(), /a post is an \.md file/);
  assert.match(r("2026-12-03/posts/Check_Out.md").join(), /a post's name must be its id/);
  assert.match(r("2026-12-03/journals/Booking.html").join(), /a journal's name must be its workstream/);
  assert.match(r("2026-12-03/notes.txt").join(), /its name must be/);
  assert.match(r(`2026-12-03/posts/${"a".repeat(65)}.md`).join(), /at most 64/);
});

test("a page's header: exactly one inert JSON block, never another script; a post's front matter in the subset agents write", () => {
  assert.deepEqual(htmlHeader(page(J)).header, J);
  assert.deepEqual(htmlHeader(`<script type='${MEDIA_TYPE.toUpperCase()}' id=x>{"a":1}</script>`).header, { a: 1 });
  assert.match(htmlHeader("<script>alert(1)</script>").reasons.join(), /no header/);
  assert.match(htmlHeader(page(J) + `<script type="${MEDIA_TYPE}">{}</script>`).reasons.join(), /2 header blocks/);
  assert.match(htmlHeader(`<script type="${MEDIA_TYPE}">{nope}</script>`).reasons.join(), /isn't JSON/);
  assert.match(htmlHeader(`<script type="${MEDIA_TYPE}">[1]</script>`).reasons.join(), /must be a JSON object/);
  const fm = frontMatter(post(['title: "Quoted: yes"', "summary: 'It''s fine'", "needs: [ND-0141, \"ND-0146\"]", "drewOn:", "  - checkout", "- calendar", "plain: a value with: colons"], "Body"));
  assert.deepEqual(fm.header, { title: "Quoted: yes", summary: "It's fine", needs: ["ND-0141", "ND-0146"], drewOn: ["checkout", "calendar"], plain: "a value with: colons" });
  assert.equal(fm.body, "Body\n");
  const bad = (lines) => frontMatter(post(lines)).reasons?.join(" | ") ?? "";
  assert.match(frontMatter("no header\n").reasons.join(), /no header/);
  assert.match(bad(["title: x", "title: y"]), /line 3: title is given twice/);
  assert.match(bad(["- orphan"]), /belongs under a "key:" line/);
  assert.match(bad(["nested:", "  key: value"]), /only "key: value" lines/);
  assert.match(bad(["title: Fixing #12"]), /quote a value that has " #"/);
  assert.match(bad(['title: "open']), /close its quote/);
  assert.match(bad(["title: 'open"]), /close its quote/);
  assert.match(bad(["needs: [a, [b]]"]), /can't hold another list/);
  assert.match(bad(["needs: [a, b"]), /must close on the same line/);
  assert.match(bad(["title: {a: 1}"]), /can't start with "\{"/);
  assert.match(bad(["title: |"]), /can't start with "\|"/);
  assert.match(bad(["# a comment"]), /only "key: value" lines/);
});

test("a journal's status: ok, warn or bad (on track, needs watching, at risk), carried on the piece; only a journal has one", () => {
  const at = { kind: "journal", date: "2026-12-03", slug: "booking" };
  for (const v of ["ok", "warn", "bad"]) assert.deepEqual(checkHeader({ ...J, status: v }, at), [], v);
  assert.match(checkHeader({ ...J, status: "green" }, at).join(), /status must be one of ok, warn, bad/);
  assert.match(checkHeader({ kind: "post", date: "2026-12-03", author: "booking-lead@harbor", title: "T", status: "ok" }, { kind: "post", date: "2026-12-03", slug: "p" }).join(), /status is a journal's/);
  assert.match(checkHeader({ kind: "front-page", date: "2026-12-03", author: "a@b", title: "T", status: "bad" }, { kind: "front-page", date: "2026-12-03", slug: null }).join(), /status is a journal's/);
  assert.equal(parsePiece("2026-12-03/journals/booking.html", page({ ...J, status: "warn" })).piece.status, "warn");
  assert.equal(parsePiece("2026-12-03/journals/booking.html", page(J)).piece.status, null, "none given: null, never a colour");
});

test("the fields: kind and date match where the file is; author, title, summary, workstream, drewOn, needs, at; every reason at once", () => {
  assert.deepEqual(checkHeader(J, { kind: "journal", date: "2026-12-03", slug: "booking" }), []);
  const w = (h, where = { kind: "journal", date: "2026-12-03", slug: "booking" }) => checkHeader(h, where).join(" | ");
  assert.match(w({ ...J, colour: "orange" }), /colour isn't a Press field/);
  assert.match(w({ ...J, kind: "magazine" }), /kind must be one of front-page, journal, post/);
  assert.match(w({ ...J, kind: "post" }), /kind is post, but the file is where a journal goes/);
  assert.match(w({ ...J, date: "2026-02-30" }), /date must be a real date/);
  assert.match(w({ ...J, date: "2026-12-02" }), /date is 2026-12-02, but the file is in the 2026-12-03 folder/);
  assert.match(w({ ...J, author: "booking-lead" }), /author must be the seat/);
  assert.match(w({ ...J, title: "" }), /title must be one line/);
  assert.match(w({ ...J, title: "a\nb" }), /title must be one line/);
  assert.match(w({ ...J, title: "x".repeat(LIMITS.title + 1) }), /at most 200/);
  assert.equal(w({ ...J, title: "x".repeat(LIMITS.title) }), "");
  assert.match(w({ ...J, summary: "x".repeat(401) }), /summary must be text, at most 400/);
  const { workstream, ...noWs } = J;
  assert.match(w(noWs), /a journal names its workstream/);
  assert.match(w({ ...J, workstream: "payments" }), /workstream must be the journal's file name \(booking\)/);
  const FP = { kind: "front-page", date: "2026-12-03", author: "lead@harbor", title: "Front" }, fp = { kind: "front-page", date: "2026-12-03", slug: null };
  assert.match(w({ ...FP, workstream: "booking" }, fp), /a front page has no workstream/);
  assert.equal(w({ ...FP, drewOn: ["checkout", "journal:booking"] }, fp), "");
  assert.match(w({ ...J, drewOn: ["journal:booking"] }), /drewOn\[0\] must be a post id/);
  assert.match(w({ ...J, drewOn: ["a", "a"] }), /drewOn\[1\] \(a\) is listed twice/);
  assert.match(w({ ...J, drewOn: "checkout" }), /drewOn must be a list/);
  const PO = { kind: "post", date: "2026-12-03", author: "x@harbor", title: "T" }, po = { kind: "post", date: "2026-12-03", slug: "t" };
  assert.match(w({ ...PO, drewOn: ["a"] }, po), /drewOn is for a journal or a front page/);
  assert.match(w({ ...PO, workstream: "Booking App" }, po), /workstream must be a workstream id/);
  assert.equal(w({ ...PO, workstream: "booking" }, po), "");
  assert.match(w({ ...J, needs: ["nd-141"] }), /needs\[0\] must be a Needs you ref like ND-0141/);
  assert.match(w({ ...J, needs: Array.from({ length: LIMITS.needs + 1 }, (_, i) => `ND-${i}`) }), /needs lists at most 60/);
  assert.match(w({ ...J, at: "yesterday" }), /at must be an ISO time/);
  assert.match(w({ ...J, at: "2026-12-03T06:30:00" }), /at must be an ISO time/, "a time with no zone is refused");
  assert.equal(w({ ...J, at: "2026-12-03T06:30:00-08:00" }), "");
  // Every reason is listed, not only the first.
  assert.equal(checkHeader({ kind: "x", colour: 1 }, { kind: "post", date: "2026-12-03", slug: "t" }).length >= 4, true);
  assert.deepEqual([...FIELDS], ["kind", "date", "author", "title", "summary", "workstream", "drewOn", "needs", "at", "status"]);
});

test("parsePiece: a good page and post, the time from the header or else the file's, and the 1 MB cap (text or stat)", () => {
  const ok = parsePiece("2026-12-03/journals/booking.html", page({ ...J, at: "2026-12-03T06:10:00-08:00" }), { size: 900, mtimeMs: 0 });
  assert.equal(ok.ok, true); assert.equal(ok.piece.at, "2026-12-03T14:10:00.000Z"); assert.equal(ok.piece.atFrom, "header"); assert.equal(ok.piece.body, null);
  const p = parsePiece("2026-12-03/posts/checkout.md", post(P, "Hello **there**."), { size: 100, mtimeMs: Date.parse("2026-12-03T12:00:00Z") });
  assert.equal(p.piece.atFrom, "file"); assert.equal(p.piece.at, "2026-12-03T12:00:00.000Z"); assert.equal(p.piece.body, "Hello **there**.\n");
  assert.equal(p.piece.slug, "checkout"); assert.equal(p.piece.title, "Checkout");
  assert.equal(parsePiece("2026-12-03/posts/checkout.md", post(P)).piece.atFrom, null, "no header time and no stat: unknown, never invented");
  assert.match(why("2026-12-03/posts/checkout.md", post(P), { size: MAX_BYTES + 1 }).join(), /larger than 1 MB/);
  assert.match(why("2026-12-03/posts/checkout.md", post(P, "x".repeat(MAX_BYTES))).join(), /larger than 1 MB/);
  assert.equal(why("2026-12-03/posts/checkout.md", post(P), { size: MAX_BYTES }).length, 0, "exactly 1 MB is allowed");
  // A wrong place and a wrong header: the path's reasons come first; the header isn't read for a file in the wrong place.
  assert.match(why("2026-12-03/posts/Bad.md", post(P)).join(), /a post's name/);
  assert.match(why("2026-12-03/posts/checkout.md", post([...P.slice(0, 2), "author: me"])).join(" | "), /author must be the seat.*\| title must be one line/);
  assert.equal(pieceLink({ date: "2026-12-03", kind: "journal", slug: "booking" }), "/home/2026-12-03/journals/booking");
  assert.equal(pieceLink({ date: "2026-12-03", kind: "front-page" }, 1), "/home/2026-12-03/front-page?r=1");
});

// ---- the reader and the spine ----
test("the busy day: the corrected front page wins, journals with the posts they drew on, also-in, Other posts, the broken file with every reason", () => {
  const p = readPress(cfgOf(FIX), { today: "2026-12-03" });
  assert.deepEqual(p.folder, { root: "work", path: "project/press" });
  assert.deepEqual(p.groups.map((g) => [g.key, g.days.map((d) => d.date)]), [["today", ["2026-12-03"]], ["week", ["2026-12-02", "2026-12-01"]]]);
  const day = p.groups[0].days[0].day;
  assert.equal(p.groups[0].days[0].label, "Thu 3 Dec");
  assert.equal(day.front.rev, 2); assert.deepEqual(day.front.revs, [1, 2]); assert.equal(day.front.link, "/home/2026-12-03/front-page");
  assert.match(day.front.title, /all 12 cafés/);
  assert.deepEqual(day.journals.map((j) => [j.piece.name, j.posts.map((x) => x.piece.slug)]), [["Booking journal", ["checkout", "calendar", "pages"]], ["Payments journal", ["checkout", "refunds"]]]);
  assert.deepEqual(day.journals[0].posts[0].alsoIn.map((j) => j.name), ["Payments journal"]);
  assert.deepEqual(day.journals[1].posts[0].alsoIn.map((j) => j.name), ["Booking journal"]);
  assert.deepEqual(day.journals[0].posts[1].alsoIn, []);
  assert.deepEqual(day.other.map((x) => x.slug), ["weekend", "suppliers"], "posts no journal drew on, newest first");
  assert.equal(day.broken.length, 1);
  assert.equal(day.broken[0].rel, "2026-12-03/posts/launch-notes.md");
  assert.deepEqual(day.broken[0].reasons.length, 5, day.broken[0].reasons.join(" | "));
  assert.equal(day.count, 1 + 2 + 6 + 1);
  assert.ok(!JSON.stringify(p).includes("Text stays"), "the spine carries no post text");
  for (const x of day.other) assert.equal(x.body, undefined);
  // The old JSON daily edition is that day's front page, as an older piece.
  const older = p.groups[1].days[1].day;
  assert.equal(older.front.source, "older"); assert.equal(older.front.title, "Booking reached four cafés"); assert.equal(older.front.link, "/home/2026-12-01/front-page");
  assert.deepEqual(p.has, { front: true, journals: true });
  assert.equal(p.opening, "/home/2026-12-03/front-page", "today's front page opens Home");
});

test("folding: today, the rest of this week from Monday, Last week, then months; older days are read only when asked", () => {
  assert.deepEqual(foldDays(["2026-12-03", "2026-11-30", "2026-11-29", "2026-11-23", "2026-11-22", "2026-10-01", "2025-12-25", "2026-12-05"], "2026-12-03").map((g) => [g.label, g.dates]), [
    ["Today", ["2026-12-03"]], ["This week", ["2026-12-05", "2026-11-30"]], ["Last week", ["2026-11-29", "2026-11-23"]],
    ["November", ["2026-11-22"]], ["October", ["2026-10-01"]], ["December 2025", ["2025-12-25"]]]);
  assert.equal(dayLabel("2025-12-25", "2026-12-03"), "Thu 25 Dec 2025");
  const later = readPress(cfgOf(FIX), { today: "2026-12-20" });
  assert.deepEqual(later.groups.map((g) => g.key), ["2026-12"]);
  // Nothing this week: the newest older day is read so Home has something to open.
  assert.ok(later.groups[0].days[0].day); assert.equal(later.groups[0].days[1].day, null);
  assert.equal(later.opening, "/home/2026-12-03/front-page", "nothing this week: the newest day with a piece, its front page");
  const month = readPress(cfgOf(FIX), { today: "2026-12-20", want: ["2026-12"] });
  assert.ok(month.groups[0].days.every((d) => d.day), "a month asked for is read whole");
  const one = readPress(cfgOf(FIX), { today: "2026-12-20", want: ["2026-12-02"] });
  assert.ok(one.groups[0].days.find((d) => d.date === "2026-12-02").day);
});

test("opening Home: today's front page, else the newest journal, else the newest post; an old welcome edition counts as the lead's first post", () => {
  const d = (front, journals, other, date = "2026-12-03") => ({ date, front, journals: journals.map((j) => ({ piece: j, posts: [] })), other, broken: [] });
  const at = (link, t) => ({ link, at: t, date: "2026-12-03" });
  assert.equal(openingOf([d(at("/f"), [at("/j", "2026-12-03T09:00:00Z")], [])], "2026-12-03"), "/f");
  assert.equal(openingOf([d(null, [at("/j1", "2026-12-03T05:00:00Z"), at("/j2", "2026-12-03T08:00:00Z")], [at("/p", "2026-12-03T10:00:00Z")])], "2026-12-04"), "/j2", "no front page that day: its newest journal");
  // The newest day with any piece wins; only within it does a front page come before a journal and a post.
  assert.equal(openingOf([d(at("/f-old"), [at("/j-old", "2026-12-02T09:00:00Z")], [], "2026-12-02"), d(null, [], [at("/p-new", "2026-12-03T01:00:00Z")])], "2026-12-03"), "/p-new");
  assert.equal(openingOf([d(null, [], [], "2026-12-04"), d(at("/f"), [], [])], "2026-12-04"), "/f", "a day with nothing readable has nothing to open");
  assert.equal(openingOf([d(null, [], [at("/p1", "2026-12-03T05:00:00Z"), at("/p2", "2026-12-03T06:00:00Z")])], "2026-12-03"), "/p2");
  assert.equal(openingOf([d(at("/f"), [], [])], "2026-12-05"), "/f", "only an older front page: it still opens");
  assert.equal(openingOf([], "2026-12-03"), null);
  // A hosted lead's Welcome edition (kind "welcome", the old format) with nothing else: Home opens on it as a post, on its day and later.
  for (const today of ["2026-12-03", "2026-12-04", "2026-12-20"]) {
    const w = readPress(cfgOf(WELCOME), { today });
    assert.equal(w.opening, "/home/2026-12-03/posts/welcome", today);
    assert.equal(w.empty, false);
  }
  const w = readPress(cfgOf(WELCOME), { today: "2026-12-03" }).groups[0].days[0].day;
  assert.deepEqual(w.other.map((x) => [x.slug, x.source, x.title]), [["welcome", "older", "Welcome, Rosa. Your team is set up."]]);
  // A newer Press post wins the opening over the welcome.
  const root = tmp(); fs.cpSync(WELCOME, root, { recursive: true });
  fs.mkdirSync(path.join(root, "project", "press", "2026-12-03", "posts"), { recursive: true });
  fs.writeFileSync(path.join(root, "project", "press", "2026-12-03", "posts", "day-one.md"), post([...P.slice(0, 2), "author: harbor-lead@harbor", "title: Day one", "at: 2026-12-03T20:00:00Z"]));
  assert.equal(readPress(cfgOf(root), { today: "2026-12-03" }).opening, "/home/2026-12-03/posts/day-one");
  assert.equal(readPress(cfgOf(tmp()), { today: "2026-12-03" }).empty, true, "no folder yet: empty, before the first post");
});

test("an old daily edition never beats a newer day's post: Home opens on today's team file, and the spine keeps it after an older day is opened", () => {
  const NEWEST = path.join(HERE, "fixtures", "press-newest"), cfg = cfgOf(NEWEST);
  const p = readPress(cfg, { today: "2026-12-04" });
  assert.equal(p.opening, "/home/2026-12-04/posts/team-app-team", "not the 16 Nov front page");
  // Opening the older day (the sidebar and the page ask for it by day or by month): today's post is still in the spine.
  for (const want of [["2026-11-16"], ["2026-11"]]) {
    const q = readPress(cfg, { today: "2026-12-04", want });
    const days = q.groups.flatMap((g) => g.days);
    assert.deepEqual(days.find((x) => x.date === "2026-12-04").day.other.map((x) => x.slug), ["team-app-team"], want.join());
    assert.equal(days.find((x) => x.date === "2026-11-16").day.front.source, "older");
  }
  const h = toHtml(spineTpl({ ok: true, ...readPress(cfg, { today: "2026-12-04", want: ["2026-11-16"] }) }, { date: "2026-11-16", kind: "front-page" }, ctx, new Map()));
  assert.match(h, /App team<span class="or-tree-sub"> · app-lead<\/span>/, "today's row stays open with its post while the older day is open");
  assert.match(h, /aria-current="page"[^>]*>.*Front page/s);
});

test("a Press file wins its slot; the older edition it displaced stays readable by its own link", () => {
  const root = tmp(); fs.cpSync(FIX, root, { recursive: true });
  const dayDir = path.join(root, "project", "press", "2026-12-01"); fs.mkdirSync(dayDir, { recursive: true });
  fs.writeFileSync(path.join(dayDir, "front-page.html"), page({ kind: "front-page", date: "2026-12-01", author: "harbor-lead@harbor", title: "Tuesday" }));
  const day = readPress(cfgOf(root), { today: "2026-12-03" }).groups[1].days.find((d) => d.date === "2026-12-01").day;
  assert.equal(day.front.source, "press"); assert.equal(day.front.title, "Tuesday");
  assert.equal(day.front.olderLink, "/home/2026-12-01/front-page?older=1");
});

test("a refresh reads only what changed (each file kept by its modified time and size)", () => {
  const root = tmp(); fs.cpSync(FIX, root, { recursive: true });
  const reads = [];
  const io = { readdir: (d) => fs.readdirSync(d, { withFileTypes: true }), stat: (f) => fs.statSync(f), readFile: (f) => { reads.push(path.basename(f)); return fs.readFileSync(f, "utf8"); } };
  const dir = path.join(root, "project", "press");
  readDay(dir, "2026-12-03", io); const first = reads.length;
  assert.equal(first, 11, "every file once");
  readDay(dir, "2026-12-03", io); assert.equal(reads.length, first, "nothing changed, nothing read");
  const f = path.join(dir, "2026-12-03", "posts", "weekend.md");
  fs.appendFileSync(f, "One more line.\n");
  readDay(dir, "2026-12-03", io); assert.deepEqual(reads.slice(first), ["weekend.md"]);
  // Dotfiles (a writer's temporary file) are never read or listed.
  fs.writeFileSync(path.join(dir, "2026-12-03", "posts", ".draft.md"), "x");
  assert.ok(!readDay(dir, "2026-12-03", io).broken.some((b) => b.rel.includes(".draft")));
  // A stray file at the top of the Press folder is listed as unreadable, never silently dropped.
  fs.writeFileSync(path.join(dir, "notes.md"), "x");
  assert.deepEqual(readPress(cfgOf(root), { today: "2026-12-03" }).strays.map((s) => s.rel), ["notes.md"]);
  // The Studio's own workstreams copy (press-streams.mjs) belongs there: never a stray, so Home never shows it as an error.
  fs.writeFileSync(path.join(dir, "workstreams.json"), JSON.stringify({ schema: "openrig.press-workstreams.v1", streams: [], retiredCodes: [] }));
  assert.deepEqual(readPress(cfgOf(root), { today: "2026-12-03" }).strays.map((s) => s.rel), ["notes.md"], "the copy isn't listed");
  // A folder by that name is no copy: still a stray.
  fs.rmSync(path.join(dir, "workstreams.json")); fs.mkdirSync(path.join(dir, "workstreams.json"));
  assert.deepEqual(readPress(cfgOf(root), { today: "2026-12-03" }).strays.map((s) => s.rel).sort(), ["notes.md", "workstreams.json"]);
  // Nor is a link by that name, even to a real copy: a link in the Press folder is listed, never silently skipped.
  const real = path.join(tmp(), "workstreams.json"); fs.writeFileSync(real, JSON.stringify({ schema: "openrig.press-workstreams.v1", streams: [], retiredCodes: [] }));
  fs.rmdirSync(path.join(dir, "workstreams.json")); fs.symlinkSync(real, path.join(dir, "workstreams.json"));
  assert.deepEqual(readPress(cfgOf(root), { today: "2026-12-03" }).strays.map((s) => s.rel).sort(), ["notes.md", "workstreams.json"], "the link is listed");
  // Or a FIFO: only a regular file is the copy.
  fs.unlinkSync(path.join(dir, "workstreams.json")); execFileSync("mkfifo", [path.join(dir, "workstreams.json")]);
  assert.deepEqual(readPress(cfgOf(root), { today: "2026-12-03" }).strays.map((s) => s.rel).sort(), ["notes.md", "workstreams.json"], "the FIFO is listed");
});

test("buildDay: a drewOn id with no such post adds nothing; a journal that drew on nothing still lists", () => {
  const piece = (kind, slug, extra = {}) => ({ kind, date: "2026-12-03", slug, rev: 1, title: slug, author: "a@b", at: "2026-12-03T01:00:00Z", drewOn: [], ...extra });
  const d = buildDay("2026-12-03", { pieces: [piece("journal", "ops", { drewOn: ["ghost"] }), piece("post", "one")], broken: [] }, null, new Map([["ops", "Operations"]]));
  assert.deepEqual(d.journals.map((j) => [j.piece.name, j.posts.length]), [["Operations journal", 0]]);
  assert.deepEqual(d.other.map((x) => x.slug), ["one"]);
});

// ---- Home's routes ----
function daemonFor() {
  const calls = [];
  const daemon = async (p) => { calls.push(p); return { status: 404, body: null }; };
  return { daemon, calls };
}
async function get(cfg, p, { host = "studio.test" } = {}) {
  const r = { code: 0, body: null, headers: null, raw: null };
  const res = { writeHead: (code, h) => { r.code = code; r.headers = h; }, end: (b) => { r.raw = String(b ?? ""); } };
  const u = new URL(`http://x/api/places/home/${p}`);
  await home({ method: "GET", url: u.pathname.replace("/api/places/home", "") + u.search, headers: { host } }, res, { path: u.pathname.replace("/api/places/home", ""), viewer: { owner: true, name: "Rosa", entityId: "rosa" },
    daemon: daemonFor().daemon, json: (_res, code, body) => { r.code = code; r.body = body; return true; }, readBody: async () => "{}", cfg });
  return r;
}
const homeCfg = (root = FIX) => { const d = tmp(); return { roots: { work: root }, dataDir: path.join(d, "data"), daemon: `http://fake-${dirs.length}`, daemonId: "daemon-test-01" }; };

test("the frame: a page's checked bytes under a sandbox CSP and nosniff; Studio links move the page, off-site links open a tab, no script runs", async () => {
  const cfg = homeCfg();
  const r = await get(cfg, "press/frame/2026-12-03/front-page?r=2");
  assert.equal(r.code, 200);
  assert.equal(r.headers["content-security-policy"], "sandbox allow-top-navigation-by-user-activation allow-popups allow-popups-to-escape-sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:");
  assert.equal(r.headers["content-security-policy"], FRAME_CSP);
  assert.equal(r.headers["x-content-type-options"], "nosniff");
  assert.equal(r.headers["content-type"], "text/html; charset=utf-8");
  assert.doesNotMatch(r.headers["content-security-policy"], /allow-scripts|allow-same-origin/);
  // The page carries <script>alert(1)</script>: it's served as written, under a policy that never runs it.
  assert.match(r.raw, /<script>alert\(1\)/);
  // This page sets its own background, so its canvas follows Studio's scheme ("light dark"); only a page with ink but no background gets "light".
  assert.match(r.raw, /^<!doctype html>\s*<base target="_blank"><meta name="color-scheme" content="light dark">/i, "first in the document; light dark for a page with its own background");
  assert.match(r.raw, /<a href="\/needs\?ref=ND-0141&amp;back=%2Fhome%2F2026-12-03%2Ffront-page" target="_top">/, "a Studio place moves the Studio page, and says which piece it came from");
  assert.match(r.raw, /<a href="https:\/\/preview\.example\.com\/booking" target="_blank" rel="noopener noreferrer">/);
  assert.equal((await get(cfg, "press/frame/2026-12-03/front-page")).raw.includes("all 12 cafés"), true, "no r: the newest");
  assert.match((await get(cfg, "press/frame/2026-12-03/front-page?r=1")).raw, /The first version/);
  assert.equal((await get(cfg, "press/frame/2026-12-03/journals/booking")).code, 200);
  // Never framed: a post, a file that breaks a rule, a slot with nothing, an older edition.
  assert.equal((await get(cfg, "press/frame/2026-12-03/posts/checkout")).code, 404);
  assert.equal((await get(cfg, "press/frame/2026-12-03/journals/nothing")).code, 404);
  assert.equal((await get(cfg, "press/frame/2026-12-01/front-page")).code, 404);
  const root = tmp(); fs.cpSync(FIX, root, { recursive: true });
  fs.writeFileSync(path.join(root, "project", "press", "2026-12-03", "front-page.r3.html"), "<p>no header</p>");
  const bad = await get(homeCfg(root), "press/frame/2026-12-03/front-page?r=3");
  assert.equal(bad.code, 404); assert.equal(bad.headers["content-security-policy"], FRAME_CSP, "even a refusal is sandboxed");
  // The frame element's own sandbox is the same, on both sides.
  assert.equal(FRAME_SANDBOX, SERVER_SANDBOX);
  assert.doesNotMatch(FRAME_SANDBOX, /allow-scripts|allow-same-origin/);
});

test("frameHtml: any <base> goes; javascript:, data: and vbscript: links lose their href; same-host links stay; works without a head", () => {
  const h = frameHtml(`<html><head><base href="https://elsewhere.example/" target="_self"></head><body><a href=" JavaScript:alert(1)">x</a><a href="data:text/html,hi">d</a>
    <a href='https://studio.test/home'>same</a><a target="_self" rel="opener" href="http://off.example/">off</a><area href="https://off.example/m"></body></html>`, "studio.test");
  assert.doesNotMatch(h, /elsewhere\.example|JavaScript:|data:text/);
  assert.match(h, /<a target="_blank" rel="noopener noreferrer">x<\/a><a target="_blank" rel="noopener noreferrer">d<\/a>/);
  assert.match(h, /<a href="\/home" target="_top">same<\/a>/);
  assert.match(h, /<a href="http:\/\/off\.example\/" target="_blank" rel="noopener noreferrer">off<\/a>/);
  assert.match(h, /<area href="https:\/\/off\.example\/m" target="_blank" rel="noopener noreferrer">/);
  assert.match(frameHtml("<!doctype html><p>hi</p>"), /^<!doctype html><base target="_blank">/);
  assert.match(frameHtml("<!-- <head> --><html lang=en><p>hi</p></html>"), /^<!-- <head> --><base target="_blank"><meta name="color-scheme" content="light dark"><html lang=en>/, "never inside a comment that looks like a head");
});

test("a file that can't be read ends with one next step: its author, else this Studio's lead (named)", async () => {
  const { brokenTpl } = await import("../web/places/home/index.mjs");
  const text = (t) => { const parts = []; const walk = (x) => { if (x == null) return; if (Array.isArray(x)) return x.forEach(walk); if (typeof x === "object" && x.strings) { x.strings.forEach((s2, i) => { parts.push(s2); walk(x.values[i]); }); return; } parts.push(String(x)); }; walk(t); return parts.join(""); };
  assert.match(text(brokenTpl("2026-12-03/posts/x.md", ["it has no title"], { author: "checkout-lead@harbor", lead: "harbor-lead@harbor" })), /Ask checkout-lead to write a corrected file\./);
  assert.match(text(brokenTpl("2026-12-03/posts/x.md", ["it has no title"], { lead: "harbor-lead@harbor" })), /Ask harbor-lead to fix it\./);
  assert.doesNotMatch(text(brokenTpl("2026-12-03/posts/x.md", ["it has no title"])), /Ask /, "nobody to name: no next step");
  assert.doesNotMatch(text(brokenTpl("2026-12-03/posts/x.md", ["it has no title"], { lead: "harbor-lead@harbor" })), /your lead/i);
  const root = tmp(); fs.cpSync(FIX, root, { recursive: true });
  const dayDir = path.join(root, "project", "press", "2026-12-01", "posts"); fs.mkdirSync(dayDir, { recursive: true });
  fs.writeFileSync(path.join(dayDir, "untitled.md"), "---\nkind: post\ndate: 2026-12-01\nauthor: rosa-lead@harbor\n---\nno title\n");
  _resetPressCache?.();
  const day = readPress(cfgOf(root), { today: "2026-12-03" }).groups[1].days.find((d) => d.date === "2026-12-01").day;
  assert.equal(day.broken.find((b) => b.rel.endsWith("untitled.md"))?.author, "rosa-lead@harbor", "a broken file keeps the author its header names");
});

test("hardening: a meta refresh never moves the frame; a symbolic link in the Press folder is never followed", () => {
  const h = frameHtml(`<html><head><meta http-equiv="refresh" content="0; url=https://elsewhere.example/"><META HTTP-EQUIV='Refresh' CONTENT='1'><meta charset="utf-8"></head><body>x</body></html>`, "studio.test");
  assert.doesNotMatch(h, /refresh/i); assert.match(h, /<meta charset="utf-8">/, "other metas stay");
  const root = tmp(); fs.cpSync(FIX, root, { recursive: true });
  const dayDir = path.join(root, "project", "press", "2026-12-01"); fs.mkdirSync(path.join(dayDir, "posts"), { recursive: true });
  const outside = path.join(root, "secret.md"); fs.writeFileSync(outside, "---\nkind: post\ndate: 2026-12-01\nauthor: a@b\ntitle: T\n---\nhi\n");
  fs.symlinkSync(outside, path.join(dayDir, "posts", "linked.md"));
  _resetPressCache?.();
  const day = readPress(cfgOf(root), { today: "2026-12-03" }).groups[1].days.find((d) => d.date === "2026-12-01").day;
  const all = [...day.journals.flatMap((j) => j.posts.map((x) => x.piece)), ...day.other];
  assert.ok(!all.some((p) => p.slug === "linked"), "a link is never shown as a post");
  assert.match(JSON.stringify(day.broken), /link to another file/, "it's listed as unreadable, with its reason");
});

test("direct frame requests never follow linked Press, day or journal folders", async () => {
  for (const part of ["press", "day", "journals"]) {
    const root = tmp(), external = tmp();
    const pressRoot = path.join(root, "project", "press"), day = "2026-12-03";
    const linked = part === "press" ? pressRoot : part === "day" ? path.join(pressRoot, day) : path.join(pressRoot, day, "journals");
    fs.mkdirSync(path.dirname(linked), { recursive: true });
    fs.symlinkSync(external, linked, "dir");
    const rel = part === "press" ? `${day}/journals/booking.html` : part === "day" ? "journals/booking.html" : "booking.html";
    fs.mkdirSync(path.dirname(path.join(external, rel)), { recursive: true });
    fs.writeFileSync(path.join(external, rel), page(J, "<p>Outside the Press</p>"));
    const frame = await get(homeCfg(root), `press/frame/${day}/journals/booking?r=1`);
    assert.equal(frame.code, 404, `${part} link must not expose an outside page through a direct URL`);
    assert.doesNotMatch(frame.raw, /Outside the Press/);
  }
});

test("a linked Press root never contributes an opening or any readable pieces", () => {
  const root = tmp(), external = tmp();
  fs.mkdirSync(path.join(root, "project"));
  fs.mkdirSync(path.join(external, "2026-12-03", "posts"), { recursive: true });
  fs.writeFileSync(path.join(external, "2026-12-03", "posts", "checkout.md"), post(P, "Outside the Press"));
  fs.symlinkSync(external, path.join(root, "project", "press"), "dir");
  const read = readPress(cfgOf(root), { today: "2026-12-03" });
  assert.equal(read.opening, null);
  assert.match(JSON.stringify(read), /link/);
});

test("one piece: a post under two journals has the day, its front page and its first journal in its breadcrumb, Also in the other, and its text without front matter", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 11, 4, 12) }); // Keep the rendering clock in the fixture year.
  const cfg = homeCfg();
  const r = await get(cfg, "press/piece/2026-12-03/posts/checkout");
  assert.equal(r.code, 200);
  assert.deepEqual(r.body.crumbs, [{ label: "Thu 3 Dec", link: "/home/2026-12-03" }, { label: "Front page", link: "/home/2026-12-03/front-page" }, { label: "Booking journal", link: "/home/2026-12-03/journals/booking" }, { label: "Checkout is two steps now. Here's what we cut.", link: null }]);
  assert.deepEqual(r.body.alsoIn, [{ name: "Payments journal", link: "/home/2026-12-03/journals/payments" }]);
  assert.match(r.body.text, /^At 14:00/); assert.doesNotMatch(r.body.text, /^---|author:/m);
  assert.equal(r.body.frame, undefined);
  const other = await get(cfg, "press/piece/2026-12-03/posts/weekend");
  assert.equal(other.body.crumbs[2].label, "Other posts"); assert.deepEqual(other.body.alsoIn, []);
  const j = await get(cfg, "press/piece/2026-12-03/journals/booking");
  // A journal leads back up to its day's front page.
  assert.deepEqual(j.body.crumbs.map((c) => c.label), ["Thu 3 Dec", "Front page", "Booking journal"]);
  assert.equal(j.body.frame, "/api/places/home/press/frame/2026-12-03/journals/booking?r=1");
  assert.equal(j.body.text, undefined);
  const f = await get(cfg, "press/piece/2026-12-03/front-page");
  assert.deepEqual([f.body.piece.rev, f.body.piece.newest, f.body.piece.revs], [2, 2, [1, 2]]);
  const f1 = await get(cfg, "press/piece/2026-12-03/front-page?r=1");
  assert.deepEqual([f1.body.piece.rev, f1.body.piece.newest], [1, 2]); assert.equal(f1.body.frame, "/api/places/home/press/frame/2026-12-03/front-page?r=1");
  // A file that breaks a rule is said with every reason, never shown; a slot with nothing is 404.
  const b = await get(cfg, "press/piece/2026-12-03/posts/launch-notes");
  assert.equal(b.body.broken.rel, "2026-12-03/posts/launch-notes.md"); assert.equal(b.body.broken.reasons.length, 5); assert.equal(b.body.text, undefined);
  assert.equal((await get(cfg, "press/piece/2026-12-03/posts/nobody")).code, 404);
  assert.equal((await get(cfg, "press/piece/2026-12-03/front-page?r=7")).code, 404);
  assert.equal((await get(cfg, "press/nothing")).code, 404);
  // A day with only posts has no "Other posts" crumb.
  const q = await get(cfg, "press/piece/2026-12-02/posts/daily");
  assert.deepEqual(q.body.crumbs.map((c) => c.label), ["Wed 2 Dec", "Front page", "Other posts", "A quiet Tuesday"], "that day has a front page");
  const root = tmp(); fs.mkdirSync(path.join(root, "project", "press", "2026-12-04", "posts"), { recursive: true });
  fs.writeFileSync(path.join(root, "project", "press", "2026-12-04", "posts", "hi.md"), post(["kind: post", "date: 2026-12-04", "author: shop-lead@shop", "title: Hello"]));
  assert.deepEqual((await get(homeCfg(root), "press/piece/2026-12-04/posts/hi")).body.crumbs.map((c) => c.label), ["Fri 4 Dec", "Hello"]);
});

test("one older piece: the old daily as that day's front page, a welcome as a post, with their mentions resolved", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 11, 4, 12) }); // Keep the rendering clock in the fixture year.
  const f = await get(homeCfg(), "press/piece/2026-12-01/front-page");
  assert.equal(f.code, 200);
  assert.equal(f.body.piece.source, "older"); assert.equal(f.body.older.edition.kind, "daily"); assert.equal(f.body.older.edition.sections.length, 2);
  assert.deepEqual(f.body.crumbs.map((c) => c.label), ["Tue 1 Dec", "Front page"]);
  const w = await get(homeCfg(WELCOME), "press/piece/2026-12-03/posts/welcome");
  assert.equal(w.body.older.edition.kind, "welcome"); assert.equal(w.body.piece.title, "Welcome, Rosa. Your team is set up.");
  assert.equal((await get(homeCfg(WELCOME), "press/piece/2026-12-03/posts/welcome?older=1")).code, 200);
  assert.equal((await get(homeCfg(), "press/piece/2026-12-03/posts/checkout?older=1")).code, 404, "no older piece in that slot");
});

test("the spine route: today and this week read at once; ?day=, ?month= and ?week=last read more", async () => {
  const cfg = homeCfg();
  const r = await get(cfg, "press");
  assert.equal(r.code, 200); assert.equal(r.body.ok, true); assert.ok(Array.isArray(r.body.groups));
  const d = await get(cfg, "press?day=2026-12-01");
  assert.ok(d.body.groups.flatMap((g) => g.days).find((x) => x.date === "2026-12-01").day);
});

// ---- the page ----
const ctx = { href: (t) => (t.home ? `/home${routeHref(t.home)}` : "/"), api: async () => null };
const press = (today = "2026-12-03", root = FIX, want = []) => ({ ok: true, ...readPress(cfgOf(root), { today, want }) });

test("the route: one stable link per piece, a version, an older piece, a broken file, a folded group", () => {
  assert.deepEqual(parseRoute(["2026-12-03", "journals", "booking"]), { date: "2026-12-03", kind: "journal", slug: "booking" });
  assert.deepEqual(parseRoute(["2026-12-03", "front-page"], { r: "1" }), { date: "2026-12-03", kind: "front-page", rev: 1 });
  assert.deepEqual(parseRoute(["2026-12-03", "posts", "checkout"], { older: "1" }), { date: "2026-12-03", kind: "post", slug: "checkout", older: true });
  assert.deepEqual(parseRoute(["2026-12-03"], { broken: "2026-12-03/posts/x.md" }), { date: "2026-12-03", broken: "2026-12-03/posts/x.md" });
  assert.deepEqual(parseRoute([], { show: "lastweek" }), { show: "lastweek" });
  // A phone's day list (the "Home" crumb): a query on bare /home only; a day's own address ignores it.
  assert.deepEqual(parseRoute([], { days: "1" }), { days: true });
  assert.deepEqual(parseRoute([], { days: "yes" }), {});
  assert.deepEqual(parseRoute(["2026-12-03"], { days: "1" }), { date: "2026-12-03" });
  assert.equal(routeHref({ days: true }), "?days=1"); assert.equal(homeHref({ days: true }), "/home?days=1");
  assert.equal(routeHref({ date: "2026-12-03", days: true }), "/2026-12-03");
  assert.equal(parseRoute(["2026-12-03", "posts", "Bad Name"]), null);
  assert.equal(parseRoute(["editions"]), null);
  assert.equal(parseRoute(["2026-12-03", "journals"]), null);
  for (const r of [{ date: "2026-12-03", kind: "journal", slug: "booking" }, { date: "2026-12-03", kind: "front-page", rev: 1 }, { date: "2026-12-03", kind: "post", slug: "c", older: true }, { date: "2026-12-03" }, {}, { days: true }])
    assert.deepEqual(pressPlace.parse(pressPlace.href(r).split("?")[0].split("/").filter(Boolean), Object.fromEntries(new URLSearchParams(pressPlace.href(r).split("?")[1] ?? ""))), r);
  assert.equal(routeHref({ date: "2026-12-03", kind: "post", slug: "checkout" }), "/2026-12-03/posts/checkout");
  assert.equal(pressPlace.shown({ home: false }), false); assert.equal(pressPlace.shown({}), true);
});

test("the sidebar: days newest first, today open, journals with how many posts they used, '<title> · <author>', also in, Other posts · N, the broken row", () => {
  const h = toHtml(spineTpl(press(), { date: "2026-12-03", kind: "post", slug: "checkout" }, ctx, new Map()));
  assert.match(h, /data-press-find/, "the search slot, empty");
  assert.match(h, /<div class="press-find" data-press-find data-pfind-area><\/div>/, "no search or chips drawn yet: the slot is empty");
  assert.doesNotMatch(h, /<input|Kind|Author|Search/, "no search or chips drawn yet");
  assert.match(h, /<b>Thu 3 Dec<\/b><span class="or-tree-sub"> · today<\/span>/);
  assert.match(h, /Booking<\/span><span class="or-tree-count">3<\/span>/);
  assert.match(h, /Payments<\/span><span class="or-tree-count">2<\/span>/);
  assert.match(h, /Checkout is two steps now\. Here's what we cut\.<span class="or-tree-sub"> · checkout-lead<\/span><\/span><span class="press-also-row">also in Payments journal<\/span>/);
  assert.match(h, /also in Booking journal/);
  assert.equal((h.match(/aria-current="page"/g) ?? []).length, 1, "a post under two journals is current once, under its first");
  assert.match(h, /Other posts<\/span><span class="or-tree-count">2<\/span>/);
  assert.match(h, /posts\/launch-notes\.md<span class="or-tree-sub"> · can't be read<\/span>/);
  assert.match(h, /href="\/home\/2026-12-03\?broken=2026-12-03%2Fposts%2Flaunch-notes\.md"/);
  assert.match(h, /Wed 2 Dec<\/span><span class="or-tree-count">2<\/span>/);
  assert.ok(h.indexOf("Thu 3 Dec") < h.indexOf("Wed 2 Dec") && h.indexOf("Wed 2 Dec") < h.indexOf("Tue 1 Dec"), "newest first");
  assert.doesNotMatch(h, /Wed 2 Dec.*A quiet Tuesday/s, "the rest of this week is one row each");
  assert.doesNotMatch(h, new RegExp(PWORDS.firstLine), "journals exist: no posts-only line");
  for (const w of ["Edition", "edition", "Briefing", "digest", "Headlines only", "stories read", "Catching up", "waiting on you"])assert.ok(!h.includes(w), w);
  // Older days fold into Last week and months.
  const later = toHtml(spineTpl(press("2026-12-20"), {}, ctx, new Map()));
  assert.match(later, /<span class="or-tree-label">December<\/span>/);
});

test("the sidebar of a posts-only Studio: posts sit in the day, and the board's line follows", () => {
  const h = toHtml(spineTpl(press("2026-12-03", WELCOME), {}, ctx, new Map()));
  assert.match(h, /Welcome, Rosa\. Your team is set up\.<span class="or-tree-sub"> · harbor-lead/);
  assert.doesNotMatch(h, /Other posts/);
  assert.match(h, new RegExp(PWORDS.firstLine.replace(/[.']/g, ".")));
  assert.equal(PWORDS.firstLine, "Your team's posts land here by day.");
});

test("the main area: breadcrumb, Made by <author> · <time>, Also in the <X> journal →, corrections, the broken message, the frame's sandbox", () => {
  const d = { kind: "post", date: "2026-12-03", crumbs: [{ label: "Thu 3 Dec", link: "/home/2026-12-03" }, { label: "Booking journal", link: "/home/2026-12-03/journals/booking" }, { label: "Checkout" }],
    alsoIn: [{ name: "Payments journal", link: "/home/2026-12-03/journals/payments" }], piece: { kind: "post", date: "2026-12-03", title: "Checkout", author: "checkout-lead@harbor", at: null, workstream: "booking" } };
  const bar = toHtml(barTpl(d, new Map()));
  assert.match(bar, /<li class="v2-phone-only"><a href="\/home\?days=1">Home<\/a><\/li><li><a href="\/home\/2026-12-03">Thu 3 Dec<\/a><\/li><li><a href="\/home\/2026-12-03\/journals\/booking">Booking journal<\/a><\/li><li><span aria-current="page">Checkout<\/span><\/li>/);
  assert.match(bar, /Made by <b>checkout-lead<\/b><\/span>/, "no time known: none shown");
  assert.match(bar, /<a class="press-also" href="\/home\/2026-12-03\/journals\/payments">Also in the Payments journal →<\/a>/);
  // The time in this browser's zone; the day first only when that local day isn't the piece's own (never a time that reads as the wrong day).
  const iso = "2026-12-03T12:00:00Z", w = new Date(iso), local = `${w.getFullYear()}-${String(w.getMonth() + 1).padStart(2, "0")}-${String(w.getDate()).padStart(2, "0")}`;
  assert.doesNotMatch(madeAt(iso, local), /Dec/);
  assert.match(madeAt(iso, "2026-11-20"), /^\d{1,2} Dec, /);
  assert.equal(madeAt(null, "2026-12-03"), "");
  assert.match(toHtml(postTpl({ ...d, streams: [{ id: "booking", name: "Booking" }] }, "")), /<p class="press-kicker">Booking · Post<\/p><h1 class="press-title">Checkout<\/h1>/);
  const fr = toHtml(frameTpl({ frame: "/api/places/home/press/frame/2026-12-03/front-page?r=2", piece: { title: "Front" } }));
  assert.match(fr, /<iframe class="press-frame" src="\/api\/places\/home\/press\/frame\/2026-12-03\/front-page\?r=2" sandbox="allow-top-navigation-by-user-activation allow-popups allow-popups-to-escape-sandbox"/);
  assert.doesNotMatch(fr, /allow-scripts|allow-same-origin/);
  const corrected = toHtml(notesTpl({ piece: { source: "press", link: "/home/2026-12-03/front-page", rev: 2, newest: 2, revs: [1, 2] } }));
  assert.match(corrected, /Corrected\. Earlier versions: <a class="lnkin" href="\/home\/2026-12-03\/front-page\?r=1">version 1<\/a>/);
  assert.match(toHtml(notesTpl({ piece: { source: "press", link: "/x", rev: 1, newest: 2, revs: [1, 2] } })), /This is version 1 of 2\. <a class="lnkin" href="\/x">Read the newest →<\/a>/);
  assert.match(toHtml(notesTpl({ piece: { source: "press", link: "/x", rev: 1, newest: 1, revs: [1] }, brokenHere: [{ rel: "2026-12-03/front-page.r2.html", reasons: ["it has no header"] }] })), /A newer version, front-page\.r2\.html, can't be read, because:.*it has no header/s);
  assert.match(toHtml(notesTpl({ piece: { source: "press", revs: [1], olderLink: "/home/2026-12-01/front-page?older=1" } })), /Written here before the Press: <a class="lnkin" href="\/home\/2026-12-01\/front-page\?older=1">Read it →<\/a>/);
  const br = toHtml(brokenTpl("2026-12-03/posts/launch-notes.md", ["one", "two"]));
  assert.match(br, /posts\/launch-notes\.md can't be read, because:<\/h1><ul><li>one<\/li><li>two<\/li><\/ul>/);
});

test("the phone: a drill list of today and this week, then the piece; a day's own rows; older groups as one row each", () => {
  const h = toHtml(drillTpl(press(), {}, new Map()));
  assert.match(h, /class="or-tree v2-drill"/);
  assert.match(h, /Thu 3 Dec · today/); assert.match(h, /Front page/); assert.match(h, />Booking</);
  assert.match(h, /Other posts<\/span><span class="or-tree-count">2/);
  assert.match(h, /href="\/home\/2026-12-03\/posts\/weekend"/);
  const day = toHtml(drillTpl(press(), { date: "2026-12-02" }, new Map()));
  assert.match(day, /Wed 2 Dec/); assert.doesNotMatch(day, /Thu 3 Dec/);
  const later = toHtml(drillTpl(press("2026-12-20"), {}, new Map()));
  assert.match(later, /href="\/home\?show=2026-12"/);
  assert.equal(dayOpening(press().groups[0].days[0].day), "/home/2026-12-03/front-page");
  assert.equal(dayOpening(press().groups[1].days[0].day), "/home/2026-12-02/front-page");
});

test("the Needs you link a writer puts in a page: /needs?ref=ND-0141 parses as a ref to find, and an opened card's own address drops it", async () => {
  const needs = (await import("../web/places/needs/index.mjs")).default;
  assert.equal(needs.parse([], { ref: "ND-0141" }).ref, "ND-0141");
  assert.equal(needs.parse([], {}).ref, undefined);
  assert.equal(needs.parse([], { ref: "x".repeat(41) }).ref, undefined);
  assert.equal(needs.href({ ref: "ND-0141" }), "?ref=ND-0141");
  assert.equal(needs.href({ ref: "ND-0141", open: "q-1" }), "?open=q-1");
  const src = fs.readFileSync(new URL("../web/places/needs/index.mjs", import.meta.url), "utf8");
  // One search across views (searchViews, shared with Go to a ref and a bare id).
  assert.match(src, /if \(\(r\.ref && !r\.open\) \|\| bareRef\)[\s\S]{0,400}searchViews\(ctx, r, d, \(items\) => findRef\(items, want\), signal\)[\s\S]{0,200}replace: true/, "found as Go to a ref finds it, in every view, then the address is the card's");
  // The link shapes are written down for writers in press.mjs's header.
  const doc = fs.readFileSync(new URL("../server/places/lib/press.mjs", import.meta.url), "utf8");
  for (const shape of ["/needs?ref=ND-0141", "/home/2026-12-03/front-page", "/home/2026-12-03/journals/booking", "/home/2026-12-03/posts/checkout"]) assert.ok(doc.includes(shape), shape);
});

test("a Press author is named as people know it: the roster's name (the kernel's Advisor), else the address's short form", () => {
  const agents = new Map([["advisor-lead@kernel", { id: "advisor-lead@kernel", name: "Advisor", app: "claude-code" }]]);
  assert.equal(authorName(agents, "advisor-lead@kernel"), "Advisor");
  assert.equal(authorName(agents, "lead@team"), "lead", "an author not on the roster: its short form, as before");
  assert.equal(authorName(null, "advisor-lead@kernel"), "Advisor", "no roster read: the kernel's member still reads by its name (kernel-team.mjs, from the address)");
  const d = { piece: { kind: "post", title: "Cedar review pack", author: "advisor-lead@kernel", at: "2026-12-15T10:21:00Z", date: "2026-12-15" } };
  assert.match(toHtml(postTpl(d, "", agents)), /<p class="press-byline"><b>Advisor<\/b>/);
  assert.doesNotMatch(toHtml(postTpl(d, "", agents)), /advisor-lead/);
});

// ---- the evening's posts in the morning's edition: a journal or front page names the day before's post as <that day>/<id> ----
test("drewOn may name the day before's post (<that day>/<id>); any other day, or a post naming one, is refused", () => {
  const h = (o) => ({ kind: "journal", date: "2026-12-17", author: "ops-lead@ops", title: "Ops", workstream: "shop-ops", ...o });
  assert.deepEqual(checkHeader(h({ drewOn: ["2026-12-16/rig-ops", "rig-kernel"] }), { kind: "journal", date: "2026-12-17", slug: "shop-ops" }), []);
  assert.match(checkHeader(h({ drewOn: ["2026-12-15/rig-ops"] }), { kind: "journal", date: "2026-12-17", slug: "shop-ops" }).join(), /the day before/);
  assert.deepEqual(checkHeader({ kind: "front-page", date: "2026-03-01", author: "a@b", title: "T", drewOn: ["2026-02-28/x", "journal:ops"] }, { kind: "front-page", date: "2026-03-01", slug: null }), [], "across a month");
});

test("last night's post nests under this morning's journal, and its breadcrumb leads up to that morning's front page and journal", async () => {
  const root = tmp(), Y = "2026-12-16", D = "2026-12-17", dir = path.join(root, "project", "press");
  fs.mkdirSync(path.join(dir, Y, "posts"), { recursive: true }); fs.mkdirSync(path.join(dir, D, "journals"), { recursive: true });
  fs.writeFileSync(path.join(dir, Y, "posts", "rig-ops.md"), post([`kind: post`, `date: ${Y}`, "author: advisor-press@kernel", 'title: "Ops moved the shop site"', "at: 2026-12-17T06:00:00Z"]));
  fs.writeFileSync(path.join(dir, D, "journals", "shop-ops.html"), page({ kind: "journal", date: D, author: "ops-lead@ops", title: "Shop ops", workstream: "shop-ops", drewOn: [`${Y}/rig-ops`] }));
  fs.writeFileSync(path.join(dir, D, "front-page.html"), page({ kind: "front-page", date: D, author: "advisor-press@kernel", title: "Morning", drewOn: ["journal:shop-ops"] }));
  _resetPressCache();
  const p = readPress(homeCfg(root), { today: D });
  const day = p.groups.flatMap((g) => g.days).find((d) => d.date === D).day;
  assert.deepEqual(day.journals.map((j) => [j.piece.slug, j.posts.map((x) => x.piece.link)]), [["shop-ops", [`/home/${Y}/posts/rig-ops`]]], "nested, linked to its own day");
  const r = await get(homeCfg(root), `press/piece/${Y}/posts/rig-ops`);
  assert.equal(r.code, 200);
  assert.deepEqual(r.body.crumbs.map((c) => [c.label, c.link]).slice(1), [["Front page", `/home/${D}/front-page`], ["Shop ops journal", `/home/${D}/journals/shop-ops`], ["Ops moved the shop site", null]]);
  assert.equal(r.body.crumbs[0].link, `/home/${D}`, "its edition is the next morning's");
});

test("a team's post keeps its id every day: today's opens as today's, with its own journal, though this morning's journal also nests yesterday's", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 11, 17, 12) }); // Keep the rendering clock in the fixture year.
  const root = tmp(), Y = "2026-12-16", D = "2026-12-17", dir = path.join(root, "project", "press");
  for (const d of [Y, D]) fs.mkdirSync(path.join(dir, d, "posts"), { recursive: true });
  fs.mkdirSync(path.join(dir, D, "journals"), { recursive: true });
  fs.writeFileSync(path.join(dir, Y, "posts", "team-app.md"), post([`kind: post`, `date: ${Y}`, "author: app-lead@shop", 'title: "Yesterday\'s app post"', "at: 2026-12-17T06:00:00Z"]));
  fs.writeFileSync(path.join(dir, D, "posts", "team-app.md"), post([`kind: post`, `date: ${D}`, "author: app-lead@shop", 'title: "Today\'s app post"', "at: 2026-12-17T13:00:00Z"]));
  // Yesterday's has a correction (.r2); today's has none: taking yesterday's slot would ask for today's .r2, which doesn't exist.
  fs.writeFileSync(path.join(dir, Y, "posts", "team-app.r2.md"), post([`kind: post`, `date: ${Y}`, "author: app-lead@shop", 'title: "Yesterday\'s app post"', "at: 2026-12-17T06:10:00Z"]));
  fs.writeFileSync(path.join(dir, D, "journals", "launch.html"), page({ kind: "journal", date: D, author: "l@shop", title: "Launch", workstream: "launch", drewOn: [`${Y}/team-app`] }));
  _resetPressCache();
  const r = await get(homeCfg(root), `press/piece/${D}/posts/team-app`);
  assert.equal(r.code, 200); assert.equal(r.body.piece.title, "Today's app post", "today's own, never yesterday's");
  assert.equal(r.body.broken, undefined);
  assert.deepEqual(r.body.crumbs.map((c) => c.label), ["Thu 17 Dec", "Other posts", "Today's app post"], "the journal drew yesterday's, not today's");
  const y = await get(homeCfg(root), `press/piece/${Y}/posts/team-app`);
  assert.equal(y.body.piece.title, "Yesterday's app post");
  assert.deepEqual(y.body.crumbs.map((c) => c.label).slice(1), ["Launch journal", "Yesterday's app post"], "yesterday's leads up to the morning that drew it");
});
