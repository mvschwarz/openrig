// A link to a file in a post or a page: the writer gives the file's own path, and the digests skill's write makes it Studio's Files link by
// this Studio's roots. A link written by hand as /files/<root>/<path> is kept only when that file is there. Seen on a computer whose work
// root is the home's work folder: the skill said the root is "usually work", so an Advisor linked /files/work/projects/library/… for a note under work/project/projects/…,
// and the person's click found no file.
import test from "node:test";
import assert from "node:assert/strict";
import { studioLink, fileTarget, fileLinks, pageFileLinks } from "../../daemon/assets/plugins/openrig-core/skills/digests/scripts/digests.mjs";

const NOTE = "/home/ann/work/project/projects/library/work-notes/handoff.md";
const ROOTS = { work: "/home/ann/work" };
const exists = (p) => p === NOTE;

test("a file's own path becomes Studio's Files link by this Studio's roots: with the work root at the home's work folder, project/ kept", () => {
  assert.deepEqual(fileTarget(NOTE, ROOTS, { exists }), { target: "/files/work/project/projects/library/work-notes/handoff.md" });
  // With a root inside another, the most specific one holds it, as Studio's own Files resolve picks.
  const both = { work: "/home/ann/work", library: "/home/ann/work/project/projects/library" };
  assert.equal(fileTarget(NOTE, both, { exists }).target, "/files/library/work-notes/handoff.md");
  assert.equal(studioLink.file(NOTE, { work: both.work, library: both.library }).target, "/files/library/work-notes/handoff.md", "whatever the roots' order");
  // A name with spaces is encoded once per segment.
  assert.equal(fileTarget("/home/ann/work/a b/c.md", ROOTS, { exists: () => true }).target, "/files/work/a%20b/c.md");
});

test("a /files/ link written by hand is kept when its file is there, refused with what to give when it isn't", () => {
  assert.deepEqual(fileTarget("/files/work/project/projects/library/work-notes/handoff.md", ROOTS, { exists }), { target: "/files/work/project/projects/library/work-notes/handoff.md" });
  // The link that was seen: project/ left out.
  assert.match(fileTarget("/files/work/projects/library/work-notes/handoff.md", ROOTS, { exists }).why, /^\/files\/work\/projects\/library\/work-notes\/handoff\.md isn't a file in Files \(nothing at projects\/library\/work-notes\/handoff\.md under the root work\)$/);
  assert.match(fileTarget("/files/notes/x.md", ROOTS, { exists }).why, /no Files root is called notes/);
  assert.ok(fileTarget("/files/work/../../etc/passwd", ROOTS, { exists: () => true }).why, "never outside the root");
  assert.match(fileTarget("/srv/elsewhere.md", ROOTS, { exists: () => true }).why, /outside Studio's Files/);
});

test("anything that isn't a file is as written: Studio's own routes, web links, a path to nothing; and nothing is checked when the roots are unknown", () => {
  for (const t of ["/home/2026-12-29/posts/launch", "/work/item/qx-1", "/needs?ref=ND-0042", "https://example.com/a", "/home/ann/missing.md"]) assert.equal(fileTarget(t, ROOTS, { exists }), null, t);
  assert.equal(fileTarget("/files/work/nope.md", {}, { exists }), null, "no roots read: unchanged");
  assert.equal(fileTarget(NOTE, undefined, { exists }), null);
});

test("write's post check: each line's file link made into Studio's; one that names no file here is written as its plain words, and said why (never a refusal)", async () => {
  const draft = { lines: [{ what: "[The handoff note](mention:1) is ready", links: [{ kind: "file", target: NOTE, text: "The note" }] },
    { what: "[The change](mention:1) merged", links: [{ kind: "change", target: "/work/change/r@a..b" }] }] };
  assert.deepEqual(fileLinks(draft, ROOTS, { exists }).notes, []);
  assert.equal(draft.lines[0].links[0].target, "/files/work/project/projects/library/work-notes/handoff.md");
  assert.equal(draft.lines[1].links[0].target, "/work/change/r@a..b");
  const bad = { date: "2026-12-29", author: "advisor-lead@kernel", title: "Today", lines: [{ what: "[The note](mention:1) is ready", links: [{ kind: "file", target: "/files/work/projects/library/work-notes/handoff.md" }] }] };
  const { notes } = fileLinks(bad, ROOTS, { exists });
  assert.equal(notes.length, 1);
  assert.match(notes[0], /^Not linked, line 1's link 1: \/files\/work\/projects\/library\/work-notes\/handoff\.md isn't a file in Files .*\. Next time, give the file's own path \(as realpath prints it\) as the link, and write makes it Studio's Files link\.$/);
  // The post is still written, with that link's words as plain text (fail open).
  const { renderPost } = await import("../../daemon/assets/plugins/openrig-core/skills/digests/scripts/press-pieces.mjs");
  const out = renderPost(bad);
  assert.match(out, /\n- The note is ready\n?$/);
  assert.doesNotMatch(out, /\/files\/work\/projects/);
});

test("roots and paths compare by their real paths: a root reached through a symlink still holds a file named by its real path", async () => {
  const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
  const real = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "files-real-"))), linked = path.join(fs.realpathSync(os.tmpdir()), `files-link-${process.pid}-${Date.now()}`);
  fs.mkdirSync(path.join(real, "notes"), { recursive: true }); fs.writeFileSync(path.join(real, "notes", "n.md"), "x"); fs.symlinkSync(real, linked);
  try {
    // The configured root is the link; the agent gives the real path (realpath), as the skill asks; and the other way round.
    assert.equal(fileTarget(path.join(real, "notes", "n.md"), { work: linked }).target, "/files/work/notes/n.md");
    assert.equal(fileTarget(path.join(linked, "notes", "n.md"), { work: real }).target, "/files/work/notes/n.md");
  } finally { fs.rmSync(linked, { force: true }); fs.rmSync(real, { recursive: true, force: true }); }
});

test("a page's links (a journal, the front page): file links made into Studio's; one that names no file here is its words, plain, and said why", () => {
  const page = `<a href="${NOTE}">the note</a> and [the note](${NOTE}) and <a href="/home/2026-12-29/front-page">today</a>`;
  const r = pageFileLinks(page, ROOTS, { exists });
  assert.deepEqual(r.notes, []);
  assert.equal(r.text, page.replaceAll(NOTE, "/files/work/project/projects/library/work-notes/handoff.md"));
  const bad = pageFileLinks(`See <a class="x" href="/files/work/projects/x.md">the old note</a> and [it](/files/work/projects/x.md).`, ROOTS, { exists });
  assert.equal(bad.text, "See the old note and it.", "written, its words kept, no broken link");
  assert.equal(bad.notes.length, 2);
  assert.match(bad.notes[0], /^Not linked: \/files\/work\/projects\/x\.md isn't a file in Files/);
});

// Review round: a name starting with two dots is a file, not a parent; an inherited name is no root; Studio's Home route stays a
// route on a computer whose homes are under /home; an href in any valid HTML form is read, and only href; a Markdown destination
// keeps its balanced parentheses.
test("a name starting with two dots is a file under the root; a real parent path is outside it", () => {
  const dotted = "/home/ann/work/..notes/a.md";
  assert.equal(fileTarget(dotted, ROOTS, { exists: (p) => p === dotted }).target, "/files/work/..notes/a.md");
  assert.match(fileTarget("/home/ann/elsewhere.md", ROOTS, { exists: () => true }).why, /outside Studio's Files/);
});

test("an inherited name (constructor, __proto__, toString) is no Files root: the ordinary unresolved note, never a throw", () => {
  for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
    assert.match(fileTarget(`/files/${name}/x.md`, ROOTS, { exists: () => true }).why, new RegExp(`no Files root is called ${name.replace(/_/g, "_")}`), name);
  }
  assert.deepEqual(fileTarget("/files/work/project/projects/library/work-notes/handoff.md", ROOTS, { exists }), { target: "/files/work/project/projects/library/work-notes/handoff.md" });
});

test("Studio's Home routes stay routes where /home is a real folder; a real file under a home still becomes a Files link", () => {
  const always = () => true;
  for (const t of ["/home", "/home/", "/home/2026-12-29/front-page", "/home/2026-12-29/journals/payments", "/home/2026-12-29/posts/launch"]) assert.equal(fileTarget(t, ROOTS, { exists: always }), null, t);
  assert.equal(fileTarget("/home/ann/work/notes/n.md", ROOTS, { exists: always }).target, "/files/work/notes/n.md");
});

test("a page's href is read in any valid form (quotes, case, spacing), and data-href is never taken for it", () => {
  const want = "/files/work/project/projects/library/work-notes/handoff.md";
  for (const [given, made] of [
    [`<a href='${NOTE}'>n</a>`, `<a href='${want}'>n</a>`],
    [`<A HREF="${NOTE}">n</A>`, `<A HREF="${want}">n</A>`],
    [`<a class="x" href = "${NOTE}" title="t">n</a>`, `<a class="x" href = "${want}" title="t">n</a>`],
  ]) assert.equal(pageFileLinks(given, ROOTS, { exists }).text, made, given);
  const page = `<a data-href="${NOTE}" href="https://example.com/a">web</a>`;
  assert.deepEqual(pageFileLinks(page, ROOTS, { exists }), { text: page, notes: [] });
});

test("a Markdown destination keeps its balanced or escaped parentheses", () => {
  const paren = "/home/ann/work/a(b).md", esc = "/home/ann/work/c(d.md";
  const ex = (p) => p === paren || p === esc || p === NOTE;
  assert.deepEqual(pageFileLinks(`[x](${paren}) after`, ROOTS, { exists: ex }), { text: "[x](/files/work/a(b).md) after".replace("a(b).md", "a%28b%29.md"), notes: [] });
  assert.equal(pageFileLinks(`[y](/home/ann/work/c\\(d.md) after`, ROOTS, { exists: ex }).text, "[y](/files/work/c%28d.md) after");
  assert.equal(pageFileLinks(`[z](${NOTE})`, ROOTS, { exists: ex }).text, "[z](/files/work/project/projects/library/work-notes/handoff.md)");
});
