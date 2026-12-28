// A page opened from a Press piece's link says "← Back to <piece> · <day>" and returns
// to that piece. The piece's path rides the link as back= (a page's frame links, server side; a post's links, in the browser), never on a
// link into Home itself (the Press keeps its own reading place), and only a Press piece's own path is ever drawn.
import { test } from "node:test";
import assert from "node:assert/strict";
import { BACK_PATH, backOf, withBack, backWords } from "../web/shell/back.mjs";
import { frameHtml } from "../server/places/lib/press-read.mjs";

const FP = "/home/2026-12-05/front-page", NOW = new Date("2026-12-07T12:00:00Z");

test("back= names only a Press piece's own path", () => {
  for (const ok of [FP, "/home/2026-12-05/journals/payments", "/home/2026-12-05/posts/hv"]) assert.ok(BACK_PATH.test(ok), ok);
  for (const no of ["/home", "/home/2026-12-05", "/needs?ref=GEN-0003", "https://evil.example/home/2026-12-05/front-page", "/home/2026-12-05/front-page?r=2", "//x/home/2026-12-05/front-page", "/home/2026-12-05/posts/../../x"]) assert.equal(BACK_PATH.test(no), false, no);
  assert.equal(backOf(`?layer=decided&back=${encodeURIComponent(FP)}`), FP);
  assert.equal(backOf("?back=%2Fneeds"), null);
});

test("withBack: Studio links get the piece; links into Home, outside links and links that already carry one don't", () => {
  assert.equal(withBack("/needs?ref=GEN-0003", FP), `/needs?ref=GEN-0003&back=${encodeURIComponent(FP)}`);
  assert.equal(withBack("/work/item/qitem-1#x", FP), `/work/item/qitem-1?back=${encodeURIComponent(FP)}#x`);
  assert.equal(withBack("/home/2026-12-04/front-page", FP), "/home/2026-12-04/front-page");
  assert.equal(withBack("https://other.example/needs", FP), "https://other.example/needs");
  assert.equal(withBack(`/needs?back=${encodeURIComponent("/home/2026-12-01/front-page")}`, FP), `/needs?back=${encodeURIComponent("/home/2026-12-01/front-page")}`);
  assert.equal(withBack("/needs", "/not-a-piece"), "/needs");
  assert.equal(withBack("/needs", null), "/needs");
});

test("the line's words: the Press names, day first and short", () => {
  assert.equal(backWords({ kind: "front-page" }, "2026-12-05", NOW), "← Back to the front page · 5 Dec");
  assert.equal(backWords({ kind: "journal", name: "Payments" }, "2026-12-05", NOW), "← Back to the Payments journal · 5 Dec");
  assert.equal(backWords({ kind: "post", title: "Two calls wait on Sam" }, "2026-12-05", NOW), "← Back to Two calls wait on Sam · 5 Dec");
  assert.equal(backWords({ kind: "post", title: "" }, "2025-12-05", NOW), "← Back to the post · 5 Dec 2025");
});

test("a page's frame: its Studio links carry back=, its Home links keep the reading state instead, outside links neither", () => {
  const page = `<p><a href="/needs?ref=GEN-0003">one call</a> <a href="/work/item/qitem-20261205000000-aaaaaaaa">the result</a> <a href="/home/2026-12-04/front-page">yesterday</a> <a href="https://example.com/x">out</a></p>`;
  const h = frameHtml(page, "studio.example", "/api/places/home/press/frame/2026-12-05/front-page?r=1&read=2026-12-03", FP);
  const enc = encodeURIComponent(FP);
  assert.match(h, new RegExp(`href="/needs\\?ref=GEN-0003&amp;back=${enc.replace(/%/g, "%")}"[^>]*target="_top"`));
  assert.match(h, new RegExp(`href="/work/item/qitem-20261205000000-aaaaaaaa\\?back=${enc}"`));
  assert.match(h, /href="\/home\/2026-12-04\/front-page\?read=2026-12-03"/);
  assert.doesNotMatch(h, /front-page\?[^"]*back=/, "never on a link into Home");
  assert.match(h, /href="https:\/\/example\.com\/x" target="_blank"/);
  // Without a piece (an older caller), nothing changes.
  assert.doesNotMatch(frameHtml(page, "studio.example", "/"), /back=/);
});

test("a post's text: its Studio links carry the post's path; its Home links don't", async () => {
  const { markdown } = await import("../web/shell/markdown.mjs");
  const ctx = { href: () => "/", api: async () => null };
  const post = "/home/2026-12-05/posts/hv";
  const h = await markdown("[the call](/needs?ref=GEN-0003) and [yesterday](/home/2026-12-04/front-page)", { ctx, studioLinks: true, back: post });
  assert.match(h, new RegExp(`href="/needs\\?ref=GEN-0003&amp;back=${encodeURIComponent(post)}"`));
  assert.match(h, /href="\/home\/2026-12-04\/front-page"/);
  const plain = await markdown("[the call](/needs?ref=GEN-0003)", { ctx, studioLinks: true });
  assert.match(plain, /href="\/needs\?ref=GEN-0003"/);
});

test("the frame route: a served front page's links into Needs you carry that front page's path", async () => {
  const { handle: home } = await import("../server/places/home.mjs");
  const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
  const root = new URL("./fixtures/press", import.meta.url).pathname, data = fs.mkdtempSync(path.join(os.tmpdir(), "press-back-"));
  const r = { code: 0, body: "" };
  const res = { writeHead: (c) => { r.code = c; }, end: (b) => { r.body = String(b ?? ""); } };
  try {
    await home({ method: "GET", url: "/press/frame/2026-12-03/front-page?r=2", headers: { host: "studio.test" } }, res, { path: "/press/frame/2026-12-03/front-page",
      viewer: { owner: true }, daemon: async () => ({ status: 404, body: null }), json: () => true, readBody: async () => "{}", cfg: { roots: { work: root }, dataDir: path.join(data, "data"), daemon: "http://fake-back" } });
  } finally { fs.rmSync(data, { recursive: true, force: true }); }
  assert.equal(r.code, 200);
  assert.match(r.body, new RegExp(`href="/needs\\?ref=ND-0141&amp;back=${encodeURIComponent("/home/2026-12-03/front-page")}"`));
});

test("a post and a page agree on which links are Studio's: every place, accounts included", async () => {
  const { STUDIO_PATH } = await import("../web/shell/markdown.mjs");
  for (const p of ["/home", "/needs?ref=GEN-0003", "/work/item/x", "/agents/a@b", "/people", "/files/work/x.md", "/apps/notes", "/accounts"]) assert.ok(STUDIO_PATH.test(p), p);
  assert.equal(STUDIO_PATH.test("/fleet"), false, "no Fleet place in this Studio");
  assert.equal(STUDIO_PATH.test("/surfaces/x"), false);
});

test("an agent's text links only addresses a place opens; any other path reads (not available)", async () => {
  const { markdown, FALLBACK_PATH } = await import("../web/shell/markdown.mjs");
  for (const ok of ["/work/item/qitem-20261207034139-000000000000000e", "/work/decision/decision-20261207-0001-x", "/needs?ref=GEN-0003", "/needs/GEN-0003", "/apps/notes", "/agents/hv-lead@hv", "/home/2026-12-05/front-page", "/home/2026-12-05/posts/hv"]) assert.ok(FALLBACK_PATH.test(ok), ok);
  for (const no of ["/home/ubuntu/app/report.md", "/accounts/x.md", "/home", "/fleet/x", "/people/x"]) assert.equal(FALLBACK_PATH.test(no), false, no);
  const ctx = { href: () => "/", api: async () => ({ ok: false }) };
  const h = await markdown("See [the report](/home/ubuntu/app/report.md) and [the request](/work/item/qitem-20261207034139-000000000000000e).", { ctx, studioFallback: true });
  assert.match(h, /the report <span class="gone">\(not available\)<\/span>/);
  assert.match(h, /href="\/work\/item\/qitem-20261207034139-000000000000000e"/);
});
