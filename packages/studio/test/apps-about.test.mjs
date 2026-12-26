// About this app: an app that ships a README (its app.json names it) has a quiet About link on its card; an open app has About in its
// "…" menu (with or without a README: its summary, keeper and address are there now). Both open the Studio's drawer, with the README rendered as Files renders Markdown. The host reads only the app folder's own file
// (a link out of the folder is refused), text, at most 256 KB, and only for an app this Studio enables.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { toHtml } from "./browser/tpl-string.mjs";
import place, { placeTpl, AWORDS, aboutOf } from "../web/places/apps/index.mjs";
import { appReadme, registeredApps, README_MAX } from "../server/host.mjs";

const studioWith = (t, apps, enabled = Object.keys(apps)) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "about-"))); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cat = path.join(dir, "catalog");
  for (const [id, { manifest, files = {} }] of Object.entries(apps)) {
    fs.mkdirSync(path.join(cat, "apps", id), { recursive: true });
    fs.writeFileSync(path.join(cat, "apps", id, "app.json"), JSON.stringify({ id, name: id[0].toUpperCase() + id.slice(1), ...manifest }));
    for (const [n, body] of Object.entries(files)) fs.writeFileSync(path.join(cat, "apps", id, n), body);
  }
  fs.writeFileSync(path.join(dir, "studio.json"), JSON.stringify({ apps: enabled, appsRoot: cat }));
  return { dir, cat };
};

test("the host reads an enabled app's own README: text, capped; none for an app without one, a disabled app, or a name that isn't a plain file name", (t) => {
  const { dir, cat } = studioWith(t, {
    writing: { manifest: { readme: "README.md" }, files: { "README.md": "# Writing\n\nHow to get the most out of it.\n" } },
    plain: { manifest: {} },
    sneaky: { manifest: { readme: "../writing/README.md" } },
    big: { manifest: { readme: "README.md" }, files: { "README.md": "x".repeat(README_MAX + 1) } },
    binary: { manifest: { readme: "README.md" }, files: { "README.md": "a\u0000b" } },
    missing: { manifest: { readme: "README.md" } },
    off: { manifest: { readme: "README.md" }, files: { "README.md": "# Off" } },
  }, ["writing", "plain", "sneaky", "big", "binary", "missing"]);
  const cfg = { studioDir: dir };
  assert.deepEqual(appReadme(cfg, "writing"), { ok: true, name: "Writing", text: "# Writing\n\nHow to get the most out of it.\n" });
  for (const [id, code] of [["plain", "none"], ["sneaky", "none"], ["missing", "none"], ["off", "none"], ["nope", "none"], ["../writing", "none"], ["big", "too_large"], ["binary", "none"]])
    assert.equal(appReadme(cfg, id).code, code, id);
  // A README that is a link out of the app's folder is refused.
  fs.writeFileSync(path.join(dir, "secret.md"), "# not the app's");
  fs.mkdirSync(path.join(cat, "apps", "linked"), { recursive: true });
  fs.writeFileSync(path.join(cat, "apps", "linked", "app.json"), JSON.stringify({ id: "linked", name: "Linked", readme: "README.md" }));
  fs.symlinkSync(path.join(dir, "secret.md"), path.join(cat, "apps", "linked", "README.md"));
  fs.writeFileSync(path.join(dir, "studio.json"), JSON.stringify({ apps: ["linked"], appsRoot: cat }));
  assert.equal(appReadme(cfg, "linked").code, "none", "a link out of the folder");
  assert.equal(appReadme({}, "writing").code, "none", "no Studio folder");
});

test("the catalog says which apps have an About page (by app.json's readme name), nothing more", (t) => {
  const { dir } = studioWith(t, { writing: { manifest: { readme: "README.md" } }, plain: { manifest: {} }, bad: { manifest: { readme: "/etc/passwd" } } });
  const got = Object.fromEntries(registeredApps({ studioDir: dir }).map((a) => [a.id, a.readme === true]));
  assert.deepEqual(got, { writing: true, plain: false, bad: false });
  assert.ok(registeredApps({ studioDir: dir }).every((a) => !Object.values(a).some((v) => typeof v === "string" && v.includes(dir))), "no folder path in the list");
});

test("the card has a quiet About link only when the app ships a README; both go to the same drawer", () => {
  const apps = [{ id: "writing", name: "Writing", folder: "studio", sub: "Posts", readme: true }, { id: "notes", name: "Notes", folder: "studio", sub: "" }];
  const h = toHtml(placeTpl({ apps, href: (k) => `/apps/${k}`, aboutHref: (a) => `/apps?peek=app-about:${a.id}` }));
  assert.match(h, /<a class="or-link ap-about" href="\/apps\?peek=app-about:writing" data-app-about="writing"[^>]*>About<\/a>/);
  assert.equal((h.match(/data-app-about=/g) ?? []).length, 1, "only the app that has one");
  assert.ok(!/data-app-about/.test(toHtml(placeTpl({ apps, href: (k) => `/apps/${k}` }))), "no link without a place to open it");
  assert.deepEqual(place.peekKinds, ["app-about"]);
  assert.equal(AWORDS.about, "About");
});

test("the drawer: the README rendered escape-first, headed About <name>; an app without one says so; a failed read says that, not 'none'", async () => {
  // The list says the app has a README and nothing else (no summary, keeper or address), so the drawer is the README's read alone.
  const ctxFor = (answer) => ({ api: async (u) => { if (u === "/api/studio/apps") return { apps: [{ id: "writing", name: "Writing", readme: true }] };
    assert.equal(u, "/api/studio/apps/writing/readme"); return answer; } });
  const ok = await aboutOf("writing", ctxFor({ ok: true, name: "Writing", text: "# Writing\n\n<script>alert(1)</script> **tips**" }));
  assert.deepEqual(ok.head, { kind: "About", name: "Writing" });
  const h = toHtml(ok.tpl);
  assert.match(h, /data-app-about-doc/); assert.match(h, /<h1 id="writing">Writing<\/h1>/, "rendered as Files renders Markdown");
  assert.ok(!h.includes("<script>"), "raw HTML in the README stays text");
  const none = await aboutOf("writing", ctxFor({ ok: false, status: 404, why: "This app has no About page here." }));
  assert.deepEqual(none.head, { kind: "About", name: "Writing" }, "the list's name");
  assert.doesNotMatch(toHtml(ok.tpl), /data-app-about-facts/, "nothing above the README when the list says nothing more"); assert.match(toHtml(none.tpl), new RegExp(AWORDS.aboutNone.replace(/[.?]/g, "\\$&")));
  const big = await aboutOf("writing", ctxFor({ ok: false, status: 413, why: "This app’s About page is too large to show here." }));
  assert.match(toHtml(big.tpl), /too large to show here/, "a README too large to show says so, not 'couldn't be read just now'");
  const failed = await aboutOf("writing", { api: async () => { throw new Error("down"); } });
  assert.match(toHtml(failed.tpl), /couldn’t be read just now/, "a failed read isn't said as 'no About page'");
});

// Through the page's real fetch (web/shell/api.mjs), not a stubbed ctx.api: a refusal arrives as { ok: false, status, why } with no code,
// so the drawer tells "no About page" (404) and "too large" (413) apart by the status the host sent.
test("the drawer reads the host's real refusals through the page's api(): 404 none, 413 too large, 503 unread", async () => {
  const { api } = await import("../web/shell/api.mjs");
  const real = globalThis.fetch;
  const answer = (status, body) => { globalThis.fetch = async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }); };
  const ctx = { api: (u) => api(u, {}, { retries: [] }) };
  try {
    answer(404, { ok: false, code: "none", why: "This app has no About page here." });
    assert.match(toHtml((await aboutOf("writing", ctx)).tpl), new RegExp(AWORDS.aboutNone.replace(/[.?]/g, "\\$&")));
    answer(413, { ok: false, code: "too_large", why: "This app’s About page is too large to show here." });
    assert.match(toHtml((await aboutOf("writing", ctx)).tpl), /too large to show here/);
    answer(503, { ok: false, code: "unread", why: "Its About page couldn’t be read just now." });
    assert.match(toHtml((await aboutOf("writing", ctx)).tpl), /couldn’t be read just now/);
  } finally { globalThis.fetch = real; }
});

// The open app's row no longer carries the summary, keeper or address (one short row): About shows them above the README,
// and an app without a README still has an About with them; one with nothing to say says it has no About page.
test("About's top: the summary, Kept by and the address (a new-tab link), then the README; markup in them stays text", async () => {
  const app = { id: "writing", name: "Writing", folder: "media", sub: "<b>Posts</b> on their way out.", by: "rosa@team", url: "https://w.fixture.test/", archived: true, readme: true };
  const ctx = (a, readme) => ({ api: async (u) => (u === "/api/studio/apps" ? { apps: [a] } : readme) });
  const h = toHtml((await aboutOf("writing", ctx(app, { ok: true, name: "Writing", text: "# Writing" }))).tpl);
  assert.match(h, /^<div class="ap-facts" data-app-about-facts><p class="ap-desc" data-app-about-summary>&lt;b&gt;Posts&lt;\/b&gt; on their way out\.<\/p>/);
  assert.match(h, /<span class="ap-part">Kept by rosa<\/span><span class="ap-part"><a class="or-link ap-url" href="https:\/\/w\.fixture\.test\/" target="_blank" rel="noopener" data-app-about-url>w\.fixture\.test<\/a><\/span><span class="ap-part">archived<\/span>/);
  assert.ok(h.indexOf("data-app-about-facts") < h.indexOf("data-app-about-doc"), "above the README");
  const onlyGroup = toHtml((await aboutOf("writing", ctx({ id: "writing", name: "Writing", folder: "media", sub: "media", readme: false }, null))).tpl);
  assert.match(onlyGroup, new RegExp(AWORDS.aboutNone.replace(/[.?]/g, "\\$&")), "a summary that is only its group's name isn't one");
  const tooBig = toHtml((await aboutOf("writing", ctx(app, { ok: false, status: 413 }))).tpl);
  assert.match(tooBig, /data-app-about-summary/); assert.match(tooBig, /too large to show here/, "the facts, and the README's own trouble");
});
