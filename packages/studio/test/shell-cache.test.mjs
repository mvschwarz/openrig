// Taps feel instant: the shell's shared stale-while-revalidate cache under ctx.api, and how the
// shell uses it (redraw only when the person isn't busy, badges at most every 30 s, a fresh cache for another person).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { swrCache, busyTyping } from "../web/shell/cache.mjs";

/** A host whose answers the test sets, counting what it was asked. */
function host() {
  const asked = [], answers = new Map();
  const api = async (path, init = {}) => { asked.push([path, init.method ?? "GET", init.signal ? "signal" : "-"]); const a = answers.get(path); return typeof a === "function" ? a() : a ?? { ok: false, status: 404, why: "no" }; };
  return { asked, answers, api };
}
const tick = () => new Promise((r) => setImmediate(r));

for (const invalidation of ["reset", "write"]) {
  test(`${invalidation} lets a new background read run without waiting for an old generation`, async () => {
    const h = host(), changed = [];
    const c = swrCache(h.api, { minAgeMs: 0, onChange: (p) => changed.push(p) });
    h.answers.set("/a", { n: 1 }); await c.reader()("/a");
    let oldDone, newDone;
    const old = new Promise((resolve) => { oldDone = resolve; });
    h.answers.set("/a", () => old); await c.reader()("/a");
    if (invalidation === "reset") c.reset();
    else { h.answers.set("/write", { ok: true }); await c.reader()("/write", { method: "POST" }); }
    h.answers.set("/a", { n: 2 }); await c.reader()("/a");
    const fresh = new Promise((resolve) => { newDone = resolve; });
    h.answers.set("/a", () => fresh);
    assert.deepEqual(await c.reader()("/a"), { n: 2 });
    const gets = () => h.asked.filter(([path, method]) => path === "/a" && method === "GET").length;
    assert.equal(gets(), 4, "revalidation belongs to the new generation");
    oldDone({ n: -1 }); await tick();
    assert.deepEqual(changed, [], "the retired answer cannot publish a change");
    assert.deepEqual(await c.reader()("/a"), { n: 2 });
    assert.equal(gets(), 4, "retiring the old read must not remove the new flight");
    newDone({ n: 3 }); await tick();
    assert.deepEqual(changed, ["/a"]);
    assert.deepEqual(await c.reader()("/a"), { n: 3 });
  });
}

test("a place's first read in a render draws the last good answer at once and asks again behind; a changed answer says so", async () => {
  const h = host(); let t = 0; const changed = [];
  const c = swrCache(h.api, { onChange: (p) => changed.push(p), now: () => t, minAgeMs: 3000 });
  h.answers.set("/a", { n: 1 });
  assert.deepEqual(await c.reader()("/a"), { n: 1 }, "never read: the host answers");
  assert.equal(h.asked.length, 1);
  h.answers.set("/a", { n: 2 }); t = 5000;
  assert.deepEqual(await c.reader()("/a"), { n: 1 }, "the next render draws the last good answer at once");
  await tick();
  assert.equal(h.asked.length, 2, "and asked the host again behind it");
  assert.deepEqual(changed, ["/a"], "the fresh answer differs, so the shell hears it");
  assert.deepEqual(await c.reader()("/a"), { n: 2 }, "the redraw gets the fresh answer");
  assert.equal(h.asked.length, 2, "younger than minAgeMs: not asked again");
  t = 9000; h.answers.set("/a", { n: 2 });
  await c.reader()("/a"); await tick();
  assert.deepEqual(changed, ["/a"], "the same answer again: no redraw");
});

test("read.missed counts the first reads the cache couldn't answer (the timing record's 'cached')", async () => {
  const h = host(); const c = swrCache(h.api, { now: () => 0, minAgeMs: 1e9 });
  h.answers.set("/a", { a: 1 }); h.answers.set("/b", { b: 1 });
  const cold = c.reader(); await cold("/a"); await cold("/a");
  assert.equal(cold.missed, 1, "a cold first read is a miss; its poll isn't counted");
  const warm = c.reader(); await warm("/a"); assert.equal(warm.missed, 0, "a cached first read is a hit");
  await warm("/b"); assert.equal(warm.missed, 1, "a url this render never saw before is a miss, even with the cache full of others");
});

test("a second read of one url in the same render goes to the host (polls, Check again, re-read after a send)", async () => {
  const h = host(); const c = swrCache(h.api, { now: () => 10_000, minAgeMs: 0 });
  h.answers.set("/poll", { v: "old" });
  await c.reader()("/poll");
  const read = c.reader();
  h.answers.set("/poll", { v: "new" });
  assert.deepEqual(await read("/poll"), { v: "old" }, "first read in this render: cached");
  assert.deepEqual(await read("/poll"), { v: "new" }, "second read: the host");
  assert.deepEqual(await read("/poll", { fresh: true }), { v: "new" });
  assert.equal(h.asked.filter(([, , s]) => s === "signal").length, 0);
});

test("an answer never replaces one from a read that started later (a slow read behind vs a newer poll)", async () => {
  const h = host(); const changed = []; let t = 0;
  const c = swrCache(h.api, { onChange: (p) => changed.push(p), now: () => t, minAgeMs: 0 });
  h.answers.set("/conv", { msgs: ["a"] }); await c.reader()("/conv");
  let releaseSlow; h.answers.set("/conv", () => new Promise((r) => { releaseSlow = () => r({ msgs: ["a"] }); }));
  const read = c.reader(); t = 1;
  assert.deepEqual(await read("/conv"), { msgs: ["a"] }, "cached; a slow read behind starts");
  h.answers.set("/conv", { msgs: ["a", "new reply"] });
  assert.deepEqual(await read("/conv"), { msgs: ["a", "new reply"] }, "the poll (second read) gets the newer answer and stores it");
  releaseSlow(); await tick();
  assert.deepEqual(changed, [], "the older answer arriving late changes nothing and redraws nothing");
  assert.deepEqual(await c.reader()("/conv", {}), { msgs: ["a", "new reply"] }, "the cache keeps the newer answer");
});

test("a write empties the cache (nothing read after a send shows a pre-send answer); a read that started before it is never kept", async () => {
  const h = host(); const c = swrCache(h.api, { now: () => 0, minAgeMs: 0 });
  h.answers.set("/items", { items: ["before"] });
  await c.reader()("/items");
  assert.equal(c.has("/items"), true);
  let release; h.answers.set("/items", () => new Promise((r) => { release = () => r({ items: ["stale, read before the send"] }); }));
  const read = c.reader(); const behindRead = read("/items"); await tick();   // cached answer drawn, a read behind is in flight
  assert.deepEqual(await behindRead, { items: ["before"] });
  h.answers.set("/send", { ok: true });
  assert.deepEqual(await c.reader()("/send", { method: "POST", body: { text: "hi" } }), { ok: true });
  assert.equal(c.has("/items"), false, "the write emptied the cache");
  release(); await tick();
  assert.equal(c.has("/items"), false, "the read that began before the send isn't kept");
  h.answers.set("/items", { items: ["after"] });
  assert.deepEqual(await c.reader()("/items"), { items: ["after"] }, "the next read is the host's, after the send");
});

test("a failure never replaces a last good answer, and is never cached; reset() forgets everything (another person's view)", async () => {
  const h = host(); let t = 0; const changed = [];
  const c = swrCache(h.api, { onChange: (p) => changed.push(p), now: () => t, minAgeMs: 0 });
  h.answers.set("/m", { ok: false, why: "Core is busy." });
  assert.deepEqual(await c.reader()("/m"), { ok: false, why: "Core is busy." }, "a failure is shown as it is");
  assert.equal(c.has("/m"), false, "and not cached");
  h.answers.set("/m", { model: 1 }); await c.reader()("/m");
  h.answers.set("/m", { ok: false, why: "timed out" }); t = 1;
  assert.deepEqual(await c.reader()("/m"), { model: 1 }); await tick();
  assert.deepEqual(await c.reader()("/m", {}), { model: 1 }, "the failed read behind kept the good answer");
  assert.deepEqual(changed, []);
  c.reset(); assert.equal(c.size(), 0);
});

test("each read gets its own copy: a place changing what it drew can't change the cache", async () => {
  const h = host(); const c = swrCache(h.api, { now: () => 0, minAgeMs: 1e9 });
  h.answers.set("/apps", { apps: [{ id: "a", archived: false }] });
  (await c.reader()("/apps")).apps[0].archived = true;
  assert.equal((await c.reader()("/apps")).apps[0].archived, false);
  const one = await c.reader()("/apps"); one.apps.push({ id: "x" });
  assert.equal((await c.reader()("/apps")).apps.length, 1);
});

test("busyTyping: focus in a field, or an unsent draft, holds a redraw; buttons and empty fields don't", () => {
  const el = (tagName, value = "", extra = {}) => ({ tagName, value, ...extra });
  const root = (fields, contains = true) => ({ contains: () => contains, querySelectorAll: () => fields });
  assert.equal(busyTyping(root([]), el("TEXTAREA")), true, "typing");
  assert.equal(busyTyping(root([]), el("INPUT")), true);
  assert.equal(busyTyping(root([]), el("DIV", "", { isContentEditable: true })), true);
  assert.equal(busyTyping(root([]), el("BUTTON")), false);
  assert.equal(busyTyping(root([el("TEXTAREA", "half a reply")]), el("BUTTON")), true, "a draft, even after focus moved to Send");
  assert.equal(busyTyping(root([el("TEXTAREA", "   ")]), null), false);
  assert.equal(busyTyping(root([], false), el("TEXTAREA")), false, "focus outside the view");
});

test("the shell: every place reads through the cache; redraws wait for the person; badges at most every 30 s; a person change resets", () => {
  const src = fs.readFileSync(new URL("../web/shell/app.mjs", import.meta.url), "utf8");
  assert.match(src, /api: read, go, href,/, "ctx.api is the render's cache reader");
  assert.match(src, /const read = \(S\.read = cache\.reader\(\)\); S\.touched = false;/, "one reader per render");
  assert.match(src, /cached: read\.missed === 0 && read\.seen\.size > 0/, "'cached' means this render's first reads all hit");
  assert.match(src, /if \(S\.touched \|\| S\.live \|\| busyTyping\(app\.querySelector\("\.vmain"\), document\.activeElement\)\) return; render\(\{ soft: true \}\);/);
  assert.match(src, /if \(!S\.read\?\.seen\.has\(path\) \|\| redrawSoon\) return;/, "only a url this view read redraws it");
  assert.match(src, /if \(soft \|\| performance\.now\(\) - S\.badgesAt < 30_000\) return;/, "badges: not on every tap");
  assert.match(src, /p\.badge\(ctxFor\(p, cache\.reader\(\)\), signal\)/, "a badge reads with its own reader, so it never redraws the page");
  assert.match(src, /cache\.reset\(\);   \/\/ another person's view/);
  assert.match(src, /globalThis\.__studioNav/, "the timing record for desk-ui before/after");
});


test("an explicit background poll notifies the shell of changed data, without forwarding its cache options", async () => {
  let body = { items: ["old"] }; const calls = [], changed = [];
  const c = swrCache(async (_path, init) => { calls.push(init); return body; }, { onChange: (p) => changed.push(p), minAgeMs: 1e9 });
  const read = c.reader(); await read("/items");
  body = { items: ["new"] }; await read("/items", { fresh: true, notify: true });
  assert.deepEqual(changed, ["/items"]); assert.deepEqual(calls.at(-1), {});
  await read("/items", { fresh: true, notify: true }); assert.equal(changed.length, 1, "identical polls do not redraw");
  body = { ok: false }; await read("/items", { fresh: true, notify: true }); assert.equal(changed.length, 1, "a failed read cannot replace good data or redraw it");
  assert.deepEqual(await c.reader()("/items"), { items: ["new"] });
});


test("a fresh reader bypasses hits but still lands its answer in the cache", async () => {
  let n = 0;
  const api = async () => ({ ok: true, n: ++n });
  const cache = swrCache(api);
  const first = await cache.reader()("/x");   // n:1, stored
  assert.equal(first.n, 1);
  const plain = await cache.reader()("/x");    // the hit answers n:1
  assert.equal(plain.n, 1);
  const fresh = await cache.reader({ fresh: true })("/x");   // bypasses the hit, stores n:2
  assert.equal(fresh.n, 2, "a fresh reader never answers from a hit");
  const after = await cache.reader()("/x");    // the plain reader now sees the fresh answer
  assert.equal(after.n, 2, "the fresh answer landed in the cache for the shared readers");
});
