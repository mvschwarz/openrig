// The files bridge's write for apps: an edit to one text file in one of this machine's own folders, only where this Studio makes
// changes. The request to studio-host is built from scratch (never the browser's headers), who made it comes from the verified identity
// only, a file changed since it was read answers 409 with its current text, and another machine's folders are never written.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Readable } from "node:stream";
import { filesBridge, byHeader, createHost } from "../server/host.mjs";

const roots = { drafts: "/srv/drafts", work: "/srv/work" };
const call = async (bridge, u, { method = "POST", body = "", headers = {}, by } = {}) => {
  let status = 0, out = "";
  const req = Object.assign(Readable.from(body ? [body] : []), { method, headers });
  const res = { writeHead(s) { status = s; }, setHeader() {}, end(b) { out = String(b ?? ""); } };
  await bridge(req, res, new URL(`http://x${u}`), by === undefined ? undefined : { by });
  return { status, body: out ? JSON.parse(out) : null };
};
// A studio-host stand-in that records every request it gets and answers with answer(body).
const host = (answer = () => ({ ok: true, mtime: 1765760000123 })) => {
  const seen = [];
  const fetchImpl = async (u, init = {}) => {
    const url = new URL(u), body = init.body ? JSON.parse(init.body) : null;
    seen.push({ path: url.pathname, method: init.method ?? "GET", headers: { ...(init.headers ?? {}) }, body });
    const out = answer(body, url);
    return out instanceof Response ? out : new Response(JSON.stringify(out));
  };
  return { seen, fetchImpl };
};
const THERE = { isFile: () => true };
const edit = (o = {}) => JSON.stringify({ root: "drafts", path: "x/post.md", content: "new words", baseMtime: 1765760000000, ...o });

test("a write is saved only where this Studio makes changes; elsewhere nothing reaches studio-host", async () => {
  const h = host();
  const off = filesBridge({ roots, writes: false }, 1, h.fetchImpl, THERE);
  const r = await call(off, "/api/studio/files/write", { body: edit() });
  assert.equal(r.status, 403);
  assert.equal(h.seen.length, 0);
  assert.equal((await call(off, "/api/studio/files/roots", { method: "GET" })).body.writes, false);
  assert.equal((await call(filesBridge({ roots: {}, writes: true }, 1, h.fetchImpl, THERE), "/api/studio/files/roots", { method: "GET" })).body.writes, true);
});

test("the request to studio-host is built from scratch: the file, its text and the change it was read at, and who made it from the verified identity", async () => {
  const h = host(), b = filesBridge({ roots, writes: true }, 1, h.fetchImpl, THERE);
  const forged = { "x-openrig-by": JSON.stringify({ person: "someone-else" }), cookie: "s=1", authorization: "Bearer x", "content-type": "application/json" };
  const r = await call(b, "/api/studio/files/write", { body: edit(), headers: forged, by: { person: "nadia" } });
  assert.deepEqual(r, { status: 200, body: { ok: true, mtime: 1765760000123 } });
  assert.equal(h.seen.length, 1);
  assert.equal(h.seen[0].path, "/api/files/write");
  assert.equal(h.seen[0].method, "POST");
  assert.deepEqual(h.seen[0].body, { path: "/srv/drafts/x/post.md", content: "new words", baseMtime: 1765760000000 });
  assert.deepEqual(h.seen[0].headers, { "content-type": "application/json", "x-openrig-by": '{"person":"nadia"}' }, "never the browser's headers");
  // Nobody verified: no header at all, so studio-host's journal says unknown (never the browser's claim).
  await call(b, "/api/studio/files/write", { body: edit(), headers: forged, by: null });
  assert.deepEqual(h.seen[1].headers, { "content-type": "application/json" });
  await call(b, "/api/studio/files/write", { body: edit(), headers: forged });
  assert.deepEqual(h.seen[2].headers, { "content-type": "application/json" });
  await call(b, "/api/studio/files/write", { body: edit(), by: { email: "ana@example.com" } });
  assert.equal(h.seen[3].headers["x-openrig-by"], '{"email":"ana@example.com"}');
});

test("a file that changed since it was read: 409 with its current text, nothing saved; other studio-host answers said plainly", async () => {
  const answering = (status, body) => filesBridge({ roots, writes: true }, 1, host(() => new Response(JSON.stringify(body), { status })).fetchImpl, THERE);
  assert.deepEqual((await call(answering(409, { ok: false, conflict: true, content: "their words", mtime: 1765760000999 }), "/api/studio/files/write", { body: edit() })).body,
    { ok: false, conflict: true, why: "It changed since you opened it, so nothing was saved.", text: "their words", truncated: false, mtime: 1765760000999 });
  assert.equal((await call(answering(415, { ok: false, error: "x" }), "/api/studio/files/write", { body: edit() })).status, 415);
  assert.equal((await call(answering(413, { ok: false, error: "x" }), "/api/studio/files/write", { body: edit() })).status, 413);
  const gone = await call(answering(404, { ok: false, gone: true, error: "x" }), "/api/studio/files/write", { body: edit() });
  assert.deepEqual([gone.status, gone.body.code], [404, "gone"], "the file went while it was open: said, nothing made");
  assert.equal((await call(answering(400, { ok: false, error: "path outside the pinned roots" }), "/api/studio/files/write", { body: edit() })).status, 404);
  const full = await call(answering(400, { ok: false, error: "ENOSPC: no space left on device" }), "/api/studio/files/write", { body: edit() });
  assert.deepEqual([full.status, full.body.why], [500, "It couldn't be saved on this machine. Nothing was changed."], "a disk or permission failure isn't called outside the files");
  assert.deepEqual((await call(answering(200, { ok: true }), "/api/studio/files/write", { body: edit() })).body, { ok: true }, "saved, though it didn't say its new change time");
});

test("a save sent and then not answered may have been made, so it is never said as try again; a studio-host that can't be reached at all is not answering", async () => {
  for (const [why, e] of [["a timeout", Object.assign(new Error("aborted"), { code: "ABORT_ERR" })], ["the connection dropped", Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })], ["no code", new Error("x")]]) {
    const b = filesBridge({ roots, writes: true }, 1, async () => { throw e; }, THERE);
    const r = await call(b, "/api/studio/files/write", { body: edit() });
    assert.deepEqual([r.status, r.body.code, r.body.why], [503, "maybe_saved", "It may have been saved. Open the file again to check before saving again."], why);
  }
  for (const code of ["ECONNREFUSED", "ENOENT"]) {
    const b = filesBridge({ roots, writes: true }, 1, async () => { throw Object.assign(new Error("x"), { code }); }, THERE);
    const r = await call(b, "/api/studio/files/write", { body: edit() });
    assert.deepEqual([r.status, r.body.code], [503, undefined], code);
    assert.match(r.body.why, /isn't answering/);
  }
  const wrapped = filesBridge({ roots, writes: true }, 1, async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); }, THERE);
  assert.equal((await call(wrapped, "/api/studio/files/write", { body: edit() })).body.code, undefined, "fetch's wrapped refusal is still unsent");
});

test("edits only: a file that isn't there isn't made, and nothing under .git is written; neither reaches studio-host", async () => {
  const h = host();
  const none = filesBridge({ roots, writes: true }, 1, h.fetchImpl, { isFile: () => false });
  const r = await call(none, "/api/studio/files/write", { body: edit({ path: "x/.claude/settings.json" }) });
  assert.deepEqual([r.status, r.body.code, r.body.why], [404, "gone", "That file isn't there, so nothing was saved. Open it again."], "said as not there: a new name never was");
  const b = filesBridge({ roots, writes: true }, 1, h.fetchImpl, THERE);
  for (const p of [".git/config", "x/.git/hooks/pre-commit", "x/.git", ".GIT/config", "x/.Git/hooks/pre-commit"]) assert.equal((await call(b, "/api/studio/files/write", { body: edit({ path: p }) })).status, 403, p);
  assert.equal(h.seen.length, 0);
  assert.equal((await call(b, "/api/studio/files/write", { body: edit({ path: "x/.github/notes.md" }) })).status, 200, "a .git-like name that isn't .git is fine");
});

test("a link into a .git folder is the .git folder: refused by its real path, nothing sent", async (t) => {
  const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bw-git-"))); t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  fs.mkdirSync(path.join(d, ".git")); fs.writeFileSync(path.join(d, ".git", "config"), "[core]\n");
  fs.symlinkSync(".git", path.join(d, "notes")); fs.writeFileSync(path.join(d, "post.md"), "words");
  const h = host(), b = filesBridge({ roots: { drafts: d }, writes: true }, 1, h.fetchImpl);
  const r = await call(b, "/api/studio/files/write", { body: edit({ path: "notes/config" }) });
  assert.equal(r.status, 403, "notes -> .git");
  assert.equal(h.seen.length, 0);
  assert.equal(fs.readFileSync(path.join(d, ".git", "config"), "utf8"), "[core]\n");
  assert.equal((await call(b, "/api/studio/files/write", { body: edit({ path: "post.md" }) })).status, 200, "a real file beside it still saves");
});

test("a save that arrives in pieces keeps every character: split inside é, a curly quote and an emoji, it reaches studio-host whole", async () => {
  for (const ch of ["é", "\u201c", "\u{1F600}"]) {
    const h = host(), b = filesBridge({ roots, writes: true }, 1, h.fetchImpl, THERE);
    const text = `${"x".repeat(70 * 1024)} caf${ch} \u201cquoted\u201d \u{1F600}\n`, buf = Buffer.from(edit({ content: text }), "utf8");
    const at = buf.indexOf(Buffer.from(ch, "utf8")) + 1;
    let status = 0;
    const req = Object.assign(Readable.from([buf.subarray(0, at), buf.subarray(at)]), { method: "POST", headers: {} });
    await b(req, { writeHead(s) { status = s; }, setHeader() {}, end() {} }, new URL("http://x/api/studio/files/write"));
    assert.equal(status, 200, ch);
    assert.equal(h.seen[0].body.content, text, `${ch} arrives whole`);
  }
});

test("only this machine's own folders, and only a file inside one: ../, the folder itself, another machine's folder and odd names never reach studio-host", async () => {
  const h = host(), b = filesBridge({ roots, writes: true }, 1, h.fetchImpl, THERE);
  for (const [why, o] of [["../ out of the folder", { path: "../work/a.md" }], ["deeper ../", { path: "x/../../../etc/passwd" }], ["absolute", { path: "/etc/passwd" }],
    ["the folder itself", { path: "" }], ["the folder as .", { path: "." }], ["an unknown folder", { root: "nope" }], ["another machine's folder id (never one of this machine's roots)", { root: "m:laptop:drafts" }],
    ["a prototype name", { root: "constructor" }], ["no folder", { root: undefined }], ["a NUL", { path: "x/a\u0000.md" }]]) {
    const r = await call(b, "/api/studio/files/write", { body: edit(o) });
    assert.equal(r.status, 404, why);
  }
  assert.equal(h.seen.length, 0);
});

test("bounded and well formed: the text's size, its change time, valid JSON, POST only", async () => {
  const h = host(), b = filesBridge({ roots, writes: true }, 1, h.fetchImpl, THERE);
  assert.equal((await call(b, "/api/studio/files/write", { body: edit({ content: "x".repeat(512 * 1024 + 1) }) })).status, 413);
  assert.equal((await call(b, "/api/studio/files/write", { body: "x".repeat(4 * 1024 * 1024 + 1) })).status, 413, "a body past the byte bound isn't read on");
  assert.equal((await call(b, "/api/studio/files/write", { body: edit({ content: "\"\n".repeat(200 * 1024) }) })).status, 200, "quotes and line breaks double the JSON, and still fit");
  assert.equal((await call(b, "/api/studio/files/write", { body: edit({ content: "x".repeat(512 * 1024) }) })).status, 200, "exactly the bound is saved");
  for (const [why, body] of [["no change time", edit({ baseMtime: undefined })], ["a text change time", edit({ baseMtime: "1765760000000" })], ["not finite", edit({ baseMtime: null })],
    ["no text", edit({ content: undefined })], ["text not a string", edit({ content: 5 })], ["not JSON", "{"]])
    assert.equal((await call(b, "/api/studio/files/write", { body })).status, 400, why);
  assert.equal((await call(b, "/api/studio/files/write", { method: "GET" })).status, 405);
  assert.equal(h.seen.length, 2, "the one at the bound and the escaped one");
});

test("byHeader: one field, person or email, a valid header value, else nothing", () => {
  assert.equal(byHeader({ person: "nadia" }), '{"person":"nadia"}');
  assert.equal(byHeader({ email: " ana@example.com " }), '{"email":"ana@example.com"}');
  const accented = byHeader({ person: "José" });
  assert.match(accented, /^[\x20-\x7e]+$/, "ASCII only, so a header can carry it");
  assert.deepEqual(JSON.parse(accented), { person: "José" });
  for (const v of [null, undefined, "nadia", {}, { person: "" }, { person: "  " }, { person: 5 }, { name: "nadia" }, { person: "a", email: "b" }, { person: "x".repeat(600) }])
    assert.equal(byHeader(v), null, JSON.stringify(v));
});

test("through the Studio: a forged x-openrig-by from the browser is never passed on; the verified person is, or nobody", async (t) => {
  for (const [person, want] of [["nadia", '{"person":"nadia"}'], [null, undefined]]) {
    const h = host();
    const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Workshop", lead: null, customer: null, owner: { name: "Owner" }, writes: true, appsRoot: null,
      roots: { drafts: "/srv/drafts" }, origins: [], dataDir: null, ...(person ? { person } : {}) };
    const fetchImpl = async () => new Response("{}", { status: 404 });
    const s = http.createServer(await createHost(cfg, { fetchImpl, files: filesBridge(cfg, 1, h.fetchImpl, THERE) }));
    await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
    const base = `http://127.0.0.1:${s.address().port}`; cfg.port = s.address().port;
    const post = (p, headers, body = edit()) => new Promise((ok, no) => {
      const rq = http.request(base + p, { method: "POST", headers: { "content-type": "application/json", origin: base, ...headers } }, (rs) => { let b = ""; rs.on("data", (c) => { b += c; }); rs.on("end", () => ok({ status: rs.statusCode, body: b ? JSON.parse(b) : null })); });
      rq.on("error", no); rq.end(body);
    });
    const r = await post("/api/studio/files/write", { "x-openrig-by": JSON.stringify({ person: "someone-else" }) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(h.seen.length, 1);
    assert.equal(h.seen[0].headers["x-openrig-by"], want, person ? "the verified person" : "unknown, never the forged one");
    // The host's own write checks: another page's Origin, or a form post, never reaches the bridge.
    assert.equal((await post("/api/studio/files/write", { origin: "https://elsewhere.example" })).status, 403);
    assert.equal((await post("/api/studio/files/write", { "content-type": "text/plain" })).status, 403);
    // Another machine's folder named in the address is refused before the bridge.
    assert.ok([403, 405].includes((await post("/api/studio/files/write?root=m%3Alaptop%3Adrafts&path=x.md", {})).status));
    assert.equal(h.seen.length, 1);
  }
});
