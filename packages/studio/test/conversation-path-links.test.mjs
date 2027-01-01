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
  // It reads by its name, never the server path: "index.html in Seed swap".
  assert.match(out, /<a class="lnkin" href="\/files\/seed-swap\/index\.html">index\.html in Seed swap<\/a>/);
  assert.doesNotMatch(out, /\/home\/ana/, "no server path left in what the person reads");
  assert.match(out, /runs on \/usr\/bin\/node\./, "not in Files: as written");
  assert.doesNotMatch(out, /not available/);
  const code = await markdown("Run `cat /home/ana/seed-swap/index.html`", { ctx, pathLinks: true });
  assert.doesNotMatch(code, /lnkin/, "inside code: untouched");
  const md = await markdown("See [the page](/home/ana/gone.html)", { ctx, pathLinks: true });
  assert.match(md, /the page <span class="gone">\(not available\)<\/span>/, "an explicit link that resolves to nothing still says so");
  const off = await markdown("Your page: /home/ana/seed-swap/index.html", { ctx });
  assert.doesNotMatch(off, /lnkin/, "without pathLinks (a file, a post): no change");
});

test("a project folder reads as the project's name; a Press post's Studio route is left as it is", async () => {
  const { pathLabel } = await import("../web/shell/markdown.mjs");
  assert.equal(pathLabel("/home/hosted/work/pottery-site"), "Pottery site");
  assert.equal(pathLabel("/home/hosted/work/pottery-site/"), "Pottery site");
  assert.equal(pathLabel("/home/hosted/work/pottery-site/index.html"), "index.html in Pottery site");
  assert.equal(pathLabel("/home/ana/notes.md"), "notes.md");
  // As Studio's Files resolve answers: a folder only when asked as an entry (entry=1); asked as a file, it isn't found.
  const folderCtx = { ...ctx, api: async (url) => new URL(url, "http://x").searchParams.get("entry") === "1" ? { ok: true, file: { root: "work", path: "pottery-site" } } : { ok: false } };
  const out = await markdown("The site is in /home/hosted/work/pottery-site now.", { ctx: folderCtx, pathLinks: true });
  assert.match(out, />Pottery site<\/a>/);
  assert.doesNotMatch(out, /\/home\/hosted/);
});

test("a post (studioLinks): Home's own /home/<date>/… route stays as written; a person's /home folder reads by its name", async () => {
  const folderCtx = { ...ctx, api: async (url) => { const target = new URL(url, "http://x").searchParams.get("target");
    return target === "/home/hosted/work/pottery-site/index.html" ? { ok: true, file: { root: "work", path: "pottery-site/index.html" } } : { ok: false }; } };
  const post = await markdown("Your site: /home/hosted/work/pottery-site/index.html is ready. See /home/2026-12-25/posts/morning", { ctx: folderCtx, pathLinks: true, studioLinks: true });
  assert.match(post, />index\.html in Pottery site<\/a>/);
  assert.doesNotMatch(post, /\/home\/hosted/);
  assert.match(post, /\/home\/2026-12-25\/posts\/morning/, "Home's own route is left as it is");
  const ws = await markdown("Workstreams: /home/workstreams", { ctx: folderCtx, pathLinks: true, studioLinks: true });
  assert.match(ws, /\/home\/workstreams/, "Home's workstreams route too");
});

test("a link written with its own words keeps them beside the same path written bare; only the bare one reads by its name", async () => {
  const out = await markdown("See /home/ana/seed-swap/index.html or [open the preview](/home/ana/seed-swap/index.html)", { ctx, pathLinks: true });
  assert.match(out, />index\.html in Seed swap<\/a>/, "the bare path reads by its name");
  assert.match(out, />open the preview<\/a>/, "the written words stay");
});

test("an extensionless file (a Dockerfile) opens its preview; a folder opens in Files, as the server found them", async () => {
  const fileCtx = { href: (t) => (t.file ? `/files/${t.file.root}/${t.file.path}` : "#"),
    api: async (url) => { const q = new URL(url, "http://x").searchParams; const target = q.get("target");
      if (target === "/home/ana/project/Dockerfile") return { ok: true, file: { root: "project", path: "Dockerfile", kind: "file" } };
      if (target === "/home/ana/project/site") return q.get("entry") === "1" ? { ok: true, file: { root: "project", path: "site", kind: "folder" } } : { ok: false };
      return { ok: false }; } };
  const toFile = (f) => `/peek/${f.root}/${f.path}`;
  const out = await markdown("Build with /home/ana/project/Dockerfile and serve /home/ana/project/site", { ctx: fileCtx, toFile, pathLinks: true });
  assert.match(out, /href="\/peek\/project\/Dockerfile"/, "the file's preview");
  assert.match(out, /href="\/files\/project\/site"/, "the folder in Files");
});

test("the server says whether a reference is a folder or a file", async () => {
  const fs = (await import("node:fs")).default, os = (await import("node:os")).default, path = (await import("node:path")).default;
  const { resolveFileReference, referenceKind } = await import("../server/file-reference.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ref-")); fs.mkdirSync(path.join(dir, "site")); fs.writeFileSync(path.join(dir, "Dockerfile"), "FROM node");
  try {
    const roots = { p: dir };
    assert.equal(referenceKind(roots, resolveFileReference(roots, path.join(dir, "Dockerfile"), { entry: true })), "file");
    assert.equal(referenceKind(roots, resolveFileReference(roots, path.join(dir, "site"), { entry: true })), "folder");
    assert.equal(referenceKind(roots, { root: "p", path: "gone" }), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a link someone wrote, with the path as its words, keeps its words, even when the same path also sits bare in the text", async () => {
  const out = await markdown("See /home/ana/seed-swap/index.html or [/home/ana/seed-swap/index.html](/home/ana/seed-swap/index.html)", { ctx, pathLinks: true });
  const links = [...out.matchAll(/<a class="lnkin" href="\/files\/seed-swap\/index\.html">([^<]*)<\/a>/g)].map((m) => m[1]);
  assert.deepEqual(links, ["index.html in Seed swap", "/home/ana/seed-swap/index.html"], "the bare one reads by its name; the written one as written");
  assert.doesNotMatch(out, /\uE000/, "the marker never shows");
  // A written link to a path that isn't in Files says so, as any written link does, even when the same path sits bare in the text.
  const gone = await markdown("See /home/ana/gone.html or [/home/ana/gone.html](/home/ana/gone.html)", { ctx, pathLinks: true });
  assert.equal((gone.match(/not available/g) ?? []).length, 1, gone);
});

// The resolver cache can be shared by several messages (one render's Map). A path checked as a folder (bare in one message, with no
// extension) and the same path checked as a file (a link someone wrote in another) are two checks, never one answer for both.
test("a cache shared by two messages checks a folder and a file of the same path separately", async () => {
  const asked = [];
  const c = { href: ctx.href, api: async (url) => { const q = new URL(url, "http://x").searchParams; asked.push(`${q.get("target")}|${q.get("entry")}`); return { ok: false }; } };
  const cache = new Map();
  await markdown("The site is in /home/ana/seed-swap now.", { ctx: c, pathLinks: true, cache });
  await markdown("See [the site](/home/ana/seed-swap).", { ctx: c, pathLinks: true, cache });
  assert.deepEqual(asked, ["/home/ana/seed-swap|1", "/home/ana/seed-swap|null"], "one folder check, one file check");
});

// Marked reads a ~~~ fence and a 4-space-indented block as code too: a path there is the agent's code, never made a link (it would print
// as link syntax), while the same path in prose still links.
test("a path in a ~~~ code block or an indented code block stays as written; in prose it still links", async () => {
  for (const src of ["Run this:\n\n~~~\ncat /home/ana/seed-swap/index.html\n~~~", "Run this:\n\n    cat /home/ana/seed-swap/index.html\n", "Run this:\n\n\tcat /home/ana/seed-swap/index.html\n"]) {
    const out = await markdown(src, { ctx, pathLinks: true });
    assert.doesNotMatch(out, /lnkin|\]\(&lt;|\]\(</, JSON.stringify(src));
    assert.match(out, /<code>[^]*cat \/home\/ana\/seed-swap\/index\.html/, JSON.stringify(src));
  }
  const prose = await markdown("Your page:\n\n~~~\nnpm start\n~~~\n\nis /home/ana/seed-swap/index.html now.", { ctx, pathLinks: true });
  assert.match(prose, />index\.html in Seed swap<\/a>/);
});

// A folder whose name has a dot (site.v2) looks like a file by its name: a bare path is asked as an entry, so the server says which it is.
test("a bare folder path with a dot in its name links to the folder in Files", async () => {
  const c = { href: ctx.href, api: async (url) => { const q = new URL(url, "http://x").searchParams;
    return q.get("target") === "/home/ana/work/site.v2" && q.get("entry") === "1" ? { ok: true, file: { root: "work", path: "site.v2", kind: "folder" } } : { ok: false }; } };
  const out = await markdown("The new site is in /home/ana/work/site.v2 now.", { ctx: c, pathLinks: true });
  assert.match(out, /<a class="lnkin" href="\/files\/work\/site\.v2">/, out);
  assert.doesNotMatch(out, /\/home\/ana/, "no server path left");
});

// Each code form on its own, and the compositions a fragment-by-fragment split lost: backticks inside an indented code line, and a fence
// left open to the end of the message (Marked reads it as code to the end).
test("paths inside every code form stay as written, each case on its own", async (t) => {
  const cases = {
    "closed ~~~ fence": "Run this:\n\n~~~\ncat /home/ana/seed-swap/index.html\n~~~",
    "4-space indented block": "Run this:\n\n    cat /home/ana/seed-swap/index.html\n",
    "tab indented block": "Run this:\n\n\tcat /home/ana/seed-swap/index.html\n",
    "indented line with a backtick span before the path": "Run this:\n\n    echo `pwd` /home/ana/seed-swap/index.html\n",
    "~~~ fence open to the end": "Run this:\n\n~~~sh\ncat /home/ana/seed-swap/index.html",
    "``` fence open to the end": "Run this:\n\n```sh\ncat /home/ana/seed-swap/index.html",
    "indented block with a blank line inside": "Run this:\n\n    cd /tmp\n\n    cat /home/ana/seed-swap/index.html\n",
    "fence inside a blockquote": "> ```sh\n> cat /home/ana/seed-swap/index.html\n> ```",
    "fence inside a list item": "- ```sh\n  cat /home/ana/seed-swap/index.html\n  ```",
    "code span over several lines": "Run ```cat\n/home/ana/seed-swap/index.html\n``` now.",
  };
  for (const [name, src] of Object.entries(cases)) await t.test(name, async () => {
    const out = await markdown(src, { ctx, pathLinks: true });
    assert.doesNotMatch(out, /lnkin|\]\(&lt;|\]\(</, out);
    assert.match(out, /<code[^>]*>[^]*\/home\/ana\/seed-swap\/index\.html/, out);
  });
  // After a closed fence, prose links again; a fence of the other kind inside doesn't close it.
  const after = await markdown("~~~\n```\ncat /home/ana/a.txt\n~~~\n\nYour page is /home/ana/seed-swap/index.html now.", { ctx, pathLinks: true });
  assert.match(after, />index\.html in Seed swap<\/a>/);
  assert.doesNotMatch(after, /\]\(&lt;\/home\/ana\/a\.txt/);
  // After code in a blockquote, a list item or a code span over lines, the prose that follows still links.
  for (const lead of ["> ```sh\n> cat /home/ana/a.txt\n> ```", "- ```sh\n  cat /home/ana/a.txt\n  ```", "Run ```cat\n/home/ana/a.txt``` now."]) {
    const out = await markdown(`${lead}\n\nYour page is /home/ana/seed-swap/index.html now.`, { ctx, pathLinks: true });
    assert.match(out, />index\.html in Seed swap<\/a>/, lead);
    assert.doesNotMatch(out, /\]\(&lt;\/home\/ana\/a\.txt/, lead);
  }
  // Triple backticks closed on the same line are inline code, not a fence: the next line's prose still links.
  const inline = await markdown("```cat /home/ana/a.txt```\nYour page is /home/ana/seed-swap/index.html now.", { ctx, pathLinks: true });
  assert.match(inline, />index\.html in Seed swap<\/a>/);
  assert.doesNotMatch(inline, /\]\(&lt;\/home\/ana\/a\.txt/);
});

// The same path in code and then in prose: the code stays as written and the prose still links. Only an occurrence
// inside code is left alone, never the same path elsewhere in the message.
test("the same path in code and in the sentence after it: the command stays literal, the sentence links", async (t) => {
  const P = "/home/ana/seed-swap/index.html";
  const cases = {
    "list fence": `- \`\`\`sh\n  cat ${P}\n  \`\`\`\n\nYour page is ${P} now.`,
    "plain fence": `\`\`\`sh\ncat ${P}\n\`\`\`\n\nYour page is ${P} now.`,
    "code span": `Run \`cat ${P}\` and your page is ${P} now.`,
    "quoted fence": `> \`\`\`sh\n> cat ${P}\n> \`\`\`\n\nYour page is ${P} now.`,
  };
  for (const [name, src] of Object.entries(cases)) await t.test(name, async () => {
    const out = await markdown(src, { ctx, pathLinks: true });
    assert.match(out, /<code[^>]*>[^<]*cat \/home\/ana\/seed-swap\/index\.html/, out);
    assert.doesNotMatch(out, /<code[^>]*>[^<]*\]\(/, "nothing made a link inside the code");
    assert.match(out, /[Yy]our page is <a class="lnkin" href="\/files\/seed-swap\/index\.html">index\.html in Seed swap<\/a> now\./, out);
  });
});

// Code is placed by where its token is in the text, never by the first matching words: the same text in earlier prose isn't the code.
test("an indented code line whose text also appears in the prose before it: the prose links, the code stays literal", async () => {
  const P = "/home/ana/seed-swap/index.html";
  const out = await markdown(`Your page is    ${P}\n\n    ${P}\n`, { ctx, pathLinks: true });
  assert.match(out, /<p>Your page is\s+<a class="lnkin" href="\/files\/seed-swap\/index\.html">index\.html in Seed swap<\/a><\/p>/, out);
  assert.match(out, /<pre><code>\/home\/ana\/seed-swap\/index\.html\n?<\/code><\/pre>/, out);
  assert.doesNotMatch(out, /<code>[^<]*\]\(/, "nothing made a link inside the code");
});

// A reference definition takes text but makes no token: code is still told apart from prose by the lexer, never by where words appear.
test("a reference definition whose title holds the code line's text: the code stays literal, the prose after it links", async () => {
  const P = "/home/ana/seed-swap/index.html";
  const out = await markdown(`[ref]: https://example.invalid/ "    ${P}"\n\n    ${P}\n\nYour page is ${P} now.\n`, { ctx, pathLinks: true });
  assert.match(out, /<pre><code>\/home\/ana\/seed-swap\/index\.html\n?<\/code><\/pre>/, out);
  assert.doesNotMatch(out, /<code>[^<]*\]\(/, "nothing made a link inside the code");
  assert.match(out, /Your page is <a class="lnkin" href="\/files\/seed-swap\/index\.html">index\.html in Seed swap<\/a> now\./, out);
});

// A picture follows what the server found, as a link does: a folder named like a picture (gallery.png), embedded as an image, opens in
// Files, never a broken picture.
test("a folder named like a picture, mentioned bare and embedded as an image, opens in Files and is never drawn as a picture", async () => {
  const c = { href: ctx.href, api: async (url) => { const q = new URL(url, "http://x").searchParams;
    return q.get("target") === "/home/ana/work/gallery.png" ? { ok: true, file: { root: "work", path: "gallery.png", kind: "folder" } } : { ok: false }; } };
  const out = await markdown("The pictures are in /home/ana/work/gallery.png now: ![Gallery](/home/ana/work/gallery.png)", { ctx: c, pathLinks: true });
  assert.doesNotMatch(out, /<img/, out);
  assert.match(out, /<a class="lnkin" href="\/files\/work\/gallery\.png">Gallery<\/a>/, out);
});

