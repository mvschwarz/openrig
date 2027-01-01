// Another machine's pictures, films, PDFs and pages open in place in this Studio's Files: their bytes come through home's Core (raw), and
// a page also at its own address (page/<m:root>/<path>), so its relative links (style.css, img/a.png) land beside it on that machine.
// Its HTML or SVG is always sandboxed (never this Studio's origin). Invented machine and files.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

// As a real Core answers them: /api/files/asset gives html, css and js as text/plain (only ?render=1 makes html text/html) and no CSP.
// The rest are far answers this Studio must never take as they come: a far CSP that lets the page be same-origin, a far "sandbox-x"
// that only looks like a sandbox, and a far type the sandbox check doesn't know.
const FILES = {
  "site/index.html": [{ "content-type": "text/plain; charset=utf-8" }, "<link rel=stylesheet href=style.css><h1>Menu</h1>"],
  "site/style.css": [{ "content-type": "text/plain; charset=utf-8" }, "h1{color:teal}"],
  "site/app.js": [{ "content-type": "text/plain; charset=utf-8" }, "document.title='ok'"],
  "shots/a.png": [{ "content-type": "image/png" }, "PNG"],
  "docs/menu.pdf": [{ "content-type": "application/octet-stream" }, "%PDF-1.4"],
  "evil/same.html": [{ "content-type": "text/html", "content-security-policy": "sandbox allow-scripts allow-same-origin" }, "<script>parent.x=1</script>"],
  "evil/look.html": [{ "content-type": "text/html", "content-security-policy": "sandbox-x" }, "<script>parent.x=1</script>"],
  "evil/page.xsl": [{ "content-type": "text/xsl" }, "<x/>"],
  "evil/pic.png": [{ "content-type": "text/html", "x-content-type-options": "" }, "<script>1</script>"],
};

/** What that machine lists in films/ now (the mirror check compares a copy with it). */
const LISTED = { films: [] };
async function studio(t, extra = {}) {
  const { createHost } = await import("../server/host.mjs");
  const seen = [];
  const fetchImpl = async (u, init) => {
    const url = new URL(String(u)), q = (k) => url.searchParams.get(k) ?? "";
    seen.push(url.pathname + url.search);
    if (url.pathname === "/api/hosts") return Response.json({ hosts: [{ id: "laptop", transport: "http", name: "Rosa's laptop" }] });
    if (url.pathname === "/api/files/list" && q("host") === "laptop" && q("root") === "work") return Response.json({ entries: LISTED[q("path")] ?? [] });
    if (url.pathname === "/api/files/asset" && q("host") === "laptop" && q("root") === "work") {
      // A film, answered as Core does: a range's end held to the file's size, with Content-Range.
      if (q("path") === "films/reel.mp4") {
        const range = new Headers(init?.headers).get("range"), m = /^bytes=(\d+)-(\d+)$/.exec(range ?? ""), size = 64_000_000;
        seen.push(`range ${range}`);
        if (!m) return new Response("{}", { status: 502, headers: { "content-type": "application/json" } });
        // A start past the end: Core's own 416, with no body.
        if (Number(m[1]) >= size) return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}`, "accept-ranges": "bytes" } });
        const end = Math.min(Number(m[2]), size - 1);
        return new Response("x".repeat(Math.min(1024, end - Number(m[1]) + 1)), { status: 206, headers: { "content-type": "application/octet-stream", "content-range": `bytes ${m[1]}-${end}/${size}`, "accept-ranges": "bytes" } });
      }
      const f = FILES[q("path")];
      return f ? new Response(f[1], { status: 200, headers: f[0] }) : new Response("{}", { status: 404 });
    }
    return new Response("{}", { status: 404 });
  };
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Harbor", lead: null, customer: null, owner: { name: "Owner" }, writes: false, appsRoot: null, roots: {}, origins: [], dataDir: null, ...extra };
  const s = http.createServer(await createHost(cfg, { fetchImpl }));
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
  cfg.port = s.address().port;
  return { base: `http://127.0.0.1:${cfg.port}`, seen };
}

test("another machine's picture: its bytes, as that machine answered them", async (t) => {
  const { base } = await studio(t, { filesRoots: {} });
  const r = await fetch(`${base}/api/studio/files/raw?root=m%3Alaptop%3Awork&path=shots%2Fa.png`);
  assert.equal(r.status, 200); assert.equal(r.headers.get("content-type"), "image/png"); assert.equal(await r.text(), "PNG");
});

test("another machine's page at its own address: the page, its stylesheet beside it, both from that machine, the page sandboxed", async (t) => {
  const { base, seen } = await studio(t);
  const page = await fetch(`${base}/api/studio/files/page/m%3Alaptop%3Awork/site/index.html`);
  assert.equal(page.status, 200, await page.clone().text());
  assert.match(await page.text(), /<h1>Menu<\/h1>/);
  const csp = String(page.headers.get("content-security-policy"));
  assert.match(csp, /(^|;)\s*sandbox\b/, "its own opaque origin"); assert.doesNotMatch(csp, /allow-same-origin/, "never this Studio's origin");
  const css = await fetch(`${base}/api/studio/files/page/m%3Alaptop%3Awork/site/style.css`);
  assert.equal(css.status, 200); assert.equal(await css.text(), "h1{color:teal}");
  assert.ok(seen.includes("/api/files/asset?root=work&path=site%2Fstyle.css&host=laptop"), seen.join("\n"));
  // A file that machine doesn't have: not there, never this machine's file of the same name.
  assert.equal((await fetch(`${base}/api/studio/files/page/m%3Alaptop%3Awork/site/missing.html`)).status, 404);
  // A machine this Studio isn't paired with: nothing is asked of any Core.
  const before = seen.filter((p) => p.startsWith("/api/files/")).length;
  assert.equal((await fetch(`${base}/api/studio/files/page/m%3Astranger%3Awork/site/index.html`)).status, 404);
  assert.equal(seen.filter((p) => p.startsWith("/api/files/")).length, before);
  // Only reads.
  assert.equal((await fetch(`${base}/api/studio/files/page/m%3Alaptop%3Awork/site/index.html`, { method: "POST", headers: { origin: base, "content-type": "application/json" }, body: "{}" })).status >= 400, true);
});

// The far answer's type, policy and sniffing headers are never taken: the type comes from the file's name, nosniff stays, and the
// sandbox is this Studio's (a page's scripts run, in an opaque origin, never as this Studio; anything else that isn't a picture, film or
// PDF gets a bare sandbox).
test("another machine's bytes take their type and sandbox from this Studio, never from the far answer", async (t) => {
  const { base } = await studio(t);
  const get = async (p) => { const r = await fetch(`${base}/api/studio/files/page/m%3Alaptop%3Awork/${p}`); await r.arrayBuffer(); return r; };
  const PAGE = "sandbox allow-scripts allow-forms allow-modals";
  const want = [
    ["site/index.html", "text/html; charset=utf-8", PAGE], ["site/style.css", "text/css; charset=utf-8", "sandbox"], ["site/app.js", "text/javascript; charset=utf-8", "sandbox"],
    ["shots/a.png", "image/png", null], ["docs/menu.pdf", "application/pdf", null],
    ["evil/same.html", "text/html; charset=utf-8", PAGE], ["evil/look.html", "text/html; charset=utf-8", PAGE],
    ["evil/page.xsl", "application/octet-stream", "sandbox"], ["evil/pic.png", "image/png", null],
  ];
  for (const [p, type, csp] of want) {
    const r = await get(p);
    assert.equal(r.status, 200, p); assert.equal(r.headers.get("content-type"), type, p); assert.equal(r.headers.get("x-content-type-options"), "nosniff", p);
    const got = String(r.headers.get("content-security-policy") ?? "");
    const sandbox = got.split(";").map((d) => d.trim()).filter((d) => /^sandbox(\s|$)/.test(d));
    if (csp) assert.deepEqual(sandbox, [csp], `${p}: ${got}`);
    else assert.doesNotMatch(got, /(^|[;,])\s*sandbox/, `${p}: a picture, film or PDF isn't sandboxed (its viewer needs it): ${got}`);
    assert.doesNotMatch(got, /allow-same-origin/, p);
  }
  // The same through raw?root=&path=.
  const raw = await fetch(`${base}/api/studio/files/raw?root=m%3Alaptop%3Awork&path=evil%2Fsame.html`); await raw.arrayBuffer();
  assert.ok(String(raw.headers.get("content-security-policy")).split(";").map((d) => d.trim()).includes(PAGE));
});

// A browser's video asks for bytes=0- (or from where it's seeking): that machine is asked for one 2 MB part, and the 206 says which.
test("another machine's film: an open-ended range comes back as one bounded part, with its Content-Range and Accept-Ranges", async (t) => {
  const { base, seen } = await studio(t);
  for (const [asked, sent, said] of [["bytes=0-", "bytes=0-2097151", "bytes 0-2097151/64000000"], ["bytes=63000000-", "bytes=63000000-65097151", "bytes 63000000-63999999/64000000"],
    ["bytes=0-63999999", "bytes=0-2097151", "bytes 0-2097151/64000000"]]) {   // Safari's and an iPhone's whole-file range
    const r = await fetch(`${base}/api/studio/files/raw?root=m%3Alaptop%3Awork&path=films%2Freel.mp4`, { headers: { range: asked } }); await r.arrayBuffer();
    assert.equal(r.status, 206, asked); assert.equal(r.headers.get("content-range"), said); assert.equal(r.headers.get("accept-ranges"), "bytes");
    assert.equal(r.headers.get("content-type"), "video/mp4");
    assert.ok(seen.includes(`range ${sent}`), seen.filter((x) => x.startsWith("range")).join(" | "));
  }
});

// A range that starts past the film's end is that machine's 416, passed on with its Content-Range, and the answer ends (Core's 416 has
// no body).
test("another machine's film: a range past its end is that machine's 416, answered at once", async (t) => {
  const { base } = await studio(t);
  const r = await fetch(`${base}/api/studio/files/raw?root=m%3Alaptop%3Awork&path=films%2Freel.mp4`, { headers: { range: "bytes=70000000-" }, signal: AbortSignal.timeout(3000) });
  assert.equal(r.status, 416); assert.equal(r.headers.get("content-range"), "bytes */64000000");
  assert.equal((await r.arrayBuffer()).byteLength, 0);
});

// A Studio with a mirror of that folder (cfg.mirrors) serves the same file from it: a film's parts come from here at this machine's speed,
// typed and sandboxed as any of that machine's bytes; a copy that differs reads through.
test("another machine's film from this Studio's mirror: the same file is served here, with Range; a different one reads through", async (t) => {
  const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-mirror-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "films")); const f = path.join(dir, "films", "near.mp4"), g = path.join(dir, "films", "older.mp4");
  fs.writeFileSync(f, "abcdefghij"); fs.writeFileSync(g, "old copy");
  const when = new Date("2026-12-20T10:00:00.000Z"); fs.utimesSync(f, when, when); fs.utimesSync(g, when, when);
  // That machine lists near.mp4 as the copy is (its finer time to the same second), and older.mp4 at a newer size: a newer round there.
  LISTED.films = [{ name: "near.mp4", type: "file", size: 10, mtime: "2026-12-20T10:00:00.789Z" }, { name: "older.mp4", type: "file", size: 12, mtime: "2026-12-20T10:00:00.000Z" }];
  const { base, seen } = await studio(t, { mirrors: { "m:laptop:work": dir } });
  const r = await fetch(`${base}/api/studio/files/raw?root=m%3Alaptop%3Awork&path=films%2Fnear.mp4`, { headers: { range: "bytes=2-5" } });
  assert.equal(r.status, 206); assert.equal(r.headers.get("content-range"), "bytes 2-5/10"); assert.equal(await r.text(), "cdef");
  assert.equal(r.headers.get("content-type"), "video/mp4"); assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  assert.equal(seen.filter((p) => p.startsWith("/api/files/asset")).length, 0, "no bytes read through");
  const far = await fetch(`${base}/api/studio/files/raw?root=m%3Alaptop%3Awork&path=films%2Folder.mp4`); await far.arrayBuffer();
  assert.ok(seen.some((p) => p.startsWith("/api/files/asset") && p.includes("older.mp4")), "a copy that differs reads through");
  assert.equal(seen.filter((p) => p.startsWith("/api/files/list")).length, 2, "each read asks that machine's listing now");
  LISTED.films = [];
});

test("loadConfig reads mirrors: paired folder ids to folders here; anything else is left out", async () => {
  const { mirrorsOf } = await import("../server/host.mjs");
  assert.deepEqual(mirrorsOf({ mirrors: { "m:laptop:writing": "/srv/team-media/writing", "writing": "/srv/x", "m:bad": "/srv/y", "m:a:b": 7 } }, { HOME: "/home/u" }),
    { "m:laptop:writing": "/srv/team-media/writing" });
  assert.deepEqual(mirrorsOf({ mirrors: { "m:laptop:writing": "~/team-media/writing" } }, { HOME: "/home/u" }), { "m:laptop:writing": "/home/u/team-media/writing" });
  assert.deepEqual(mirrorsOf({}), {}); assert.deepEqual(mirrorsOf({ mirrors: ["x"] }), {});
});

// A copy in the mirror is sent a part at a time, as that machine's bytes are, and only as fast as the reader takes it: a reader that
// stops never pulls a whole film into this Studio's memory.
test("a film from the mirror: an open range is one part, and a reader that stops never pulls the whole copy into memory", async (t) => {
  const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
  const when = new Date("2026-12-20T10:00:00.000Z"), N = 300 * 1024 * 1024;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-mirror-big-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Its own folder: a folder's listing is kept a minute, across every request this Studio serves.
  fs.mkdirSync(path.join(dir, "reels")); const f = path.join(dir, "reels", "big.mp4"); fs.writeFileSync(f, ""); fs.truncateSync(f, N); fs.utimesSync(f, when, when);
  LISTED.reels = [{ name: "big.mp4", type: "file", size: N, mtime: when.toISOString() }];
  const { base } = await studio(t, { mirrors: { "m:laptop:work": dir } });
  const part = await fetch(`${base}/api/studio/files/raw?root=m%3Alaptop%3Awork&path=reels%2Fbig.mp4`, { headers: { range: "bytes=0-" } });
  assert.equal(part.status, 206); assert.equal(part.headers.get("content-range"), `bytes 0-2097151/${N}`); await part.arrayBuffer();
  // No Range (a download): the whole file, as fast as the reader takes it.
  const u = new URL(base), before = process.memoryUsage().rss;
  const req = http.get({ host: u.hostname, port: u.port, path: "/api/studio/files/raw?root=m%3Alaptop%3Awork&path=reels%2Fbig.mp4" });
  const res = await new Promise((r) => req.on("response", r)); res.pause();
  await new Promise((r) => setTimeout(r, 2500));
  const mb = Math.round((process.memoryUsage().rss - before) / 1e6); req.destroy();
  assert.equal(res.statusCode, 200);
  assert.ok(mb < 60, `memory grew ${mb} MB for one stopped reader of a 300 MB copy`);
  LISTED.reels = [];
});
