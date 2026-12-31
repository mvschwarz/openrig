// A paired machine's shared folders from the home Studio (server/places/machinefiles.mjs), through home's Core read-through for
// GET /api/files/{roots,list,read}. The origin decides what it shares; read only, text only; no origin path ever reaches the page.
import test from "node:test";
import assert from "node:assert/strict";
import { createMachineFiles, machineRootOf } from "../server/places/machinefiles.mjs";

const MACHINES = { machines: async () => ({ machines: [{ id: "laptop", name: "Rosa's laptop" }, { id: "old", name: "Old box" }, { id: "down", name: "Down" }] }) };
function setup(answers) {
  const seen = [];
  const h = createMachineFiles({ machines: MACHINES });
  const call = async (url) => { let out; const u = new URL(url, "http://x");
    await h({ method: "GET", url }, null, { path: u.pathname, daemon: { get: async (p) => { seen.push(p); return answers(p); } }, json: (status, body) => { out = { status, body }; } }); return out; };
  return { call, seen };
}

test("roots: the machine's shared folders as m:<machine>:<name>, never their paths; none is its own line", async () => {
  const { call, seen } = setup((p) => p.startsWith("/api/files/roots?host=laptop") ? { status: 200, body: { roots: [{ name: "work", path: "/home/rosa/work" }, { name: "../x", path: "/" }] } }
    : { status: 200, body: { roots: [], hint: "No allowlist roots configured." } });
  const r = await call("/laptop/roots");
  // Any name Core lists without ':' is carried: it's only a name, which the origin looks up in its own allowlist (never a path here).
  assert.deepEqual(r, { status: 200, body: { roots: [{ id: "m:laptop:work", name: "work" }, { id: "m:laptop:../x", name: "../x" }] } });
  assert.doesNotMatch(JSON.stringify(r), /\/home\/rosa/);
  assert.equal(seen[0], "/api/files/roots?host=laptop");
  const none = await call("/old/roots");
  assert.deepEqual(none.body, { ok: false, none: true, why: "Old box shares no folders. Its owner can share some with OPENRIG_FILES_ALLOWLIST on its OpenRig." });
});

test("tree and read through the read-through; binary is 415; the origin's refusal, an older Core and an unreachable machine are each said", async () => {
  const { call, seen } = setup((p) => {
    if (p.startsWith("/api/files/list?root=work&path=src&host=laptop")) return { status: 200, body: { root: "work", path: "src", entries: [{ name: "a.md", type: "file", size: 3, mtime: "2026-12-09T04:00:00.000Z" }, { name: "lib", type: "dir", size: null, mtime: null }, { name: "sock", type: "other" }] } };
    if (p.startsWith("/api/files/read?root=work&path=a.md&host=laptop")) return { status: 200, body: { content: "# a", binary: false, truncated: false, absolutePath: "/home/rosa/work/a.md" } };
    if (p.startsWith("/api/files/read?root=work&path=b.png&host=laptop")) return { status: 200, body: { content: "", binary: true } };
    if (p.startsWith("/api/files/read?root=work&path=..")) return { status: 400, body: { error: "path_escape" } };
    if (p.includes("host=old")) return { status: 403, body: { error: "read_through_path_not_allowed" } };
    return { status: 502, body: { error: "remote_read_failed", failureClass: "unreachable" } };
  });
  assert.deepEqual((await call("/laptop/tree?root=m%3Alaptop%3Awork&path=src")).body, { entries: [{ name: "a.md", dir: false, size: 3, changed: "2026-12-09T04:00:00.000Z" }, { name: "lib", dir: true }, { name: "sock", dir: false }] }, "a link ('other') is listed as a file, so a folder never reads empty for it");
  const a = await call("/laptop/read?root=m%3Alaptop%3Awork&path=a.md");
  assert.deepEqual(a.body, { text: "# a", truncated: false }, "never the origin's absolute path");
  assert.equal((await call("/laptop/read?root=m%3Alaptop%3Awork&path=b.png")).status, 415);
  assert.equal((await call("/laptop/read?root=m%3Alaptop%3Awork&path=..%2Fetc%2Fpasswd")).status, 404, "the origin's refusal, as not available");
  const older = await call("/old/tree?root=m%3Aold%3Awork&path=");
  assert.deepEqual([older.status, older.body.older, older.body.why], [409, true, "Old box's files need a newer OpenRig on this machine or on Old box."]);
  const down = await call("/down/read?root=m%3Adown%3Awork&path=a.md");
  assert.deepEqual([down.status, down.body.why], [503, "Down couldn't be reached just now."]);
  assert.ok(seen.every((p) => /^\/api\/files\/(roots|list|read)\?/.test(p)), "only the three reads, never a write or raw bytes");
});

test("only a machine home's list names, and only that machine's own folder ids", async () => {
  const { call, seen } = setup(() => ({ status: 200, body: { roots: [] } }));
  assert.equal((await call("/elsewhere/roots")).status, 404);
  assert.equal((await call("/laptop/tree?root=m%3Aold%3Awork&path=")).status, 404, "another machine's folder id");
  assert.equal((await call("/laptop/tree?root=work&path=")).status, 404, "this machine's own root id isn't a paired folder");
  assert.equal(seen.length, 0);
  assert.equal(machineRootOf("m:laptop:work")?.root, "work"); assert.equal(machineRootOf("m:a:b:c"), null);
});

test("a folder named as Core allows it ('My Project', '_scratch') is listed, never 'shares no folders'; an auth failure and a Core without files are each said", async () => {
  const { call } = setup((p) => p.startsWith("/api/files/roots?host=laptop") ? { status: 200, body: { roots: [{ name: "My Project", path: "/a" }, { name: "_scratch", path: "/b" }, { name: "bad:name", path: "/c" }] } }
    : p.startsWith("/api/files/roots?host=old") ? { status: 502, body: { error: "remote_read_failed", failureClass: "auth-failed" } }
    : { status: 503, body: { error: "files_routes_unavailable" } });
  assert.deepEqual((await call("/laptop/roots")).body.roots, [{ id: "m:laptop:My Project", name: "My Project" }, { id: "m:laptop:_scratch", name: "_scratch" }]);
  assert.equal(machineRootOf("m:laptop:My Project")?.root, "My Project");
  assert.deepEqual((await call("/old/roots")).body, { ok: false, status: 502, why: "This Studio couldn't sign in to Old box's OpenRig just now." });
  assert.deepEqual((await call("/down/roots")).body, { ok: false, none: true, why: "Down's OpenRig doesn't share files." });
  assert.equal((await call("/%E0%A4%A/roots")).status, 404, "a malformed % is no machine, never a 500");
});

// A paired machine's shared folder is used as this machine's own: an earlier version by its commit id, its versions, its bytes and a save. A folder that machine's
// Studio keeps (studioFiles) is saved by the version it was read at, so it is one version there by who saved it here.
test("a paired machine's folder: read by version, versions, bytes and a save, each through home's Core for that machine", async () => {
  const REV = "a".repeat(40), posted = [];
  const answers = (p) => {
    if (p.startsWith("/api/files/roots?host=laptop")) return { status: 200, body: { roots: [{ name: "writing", writes: true, studioFiles: true, versioned: true }, { name: "notes", writes: true, studioFiles: false }, { name: "old" }] } };
    if (p === `/api/files/read?root=writing&path=x%2Fa.md&host=laptop&rev=${REV}`) return { status: 200, body: { ok: true, kind: "text", content: "then", rev: REV } };
    if (p === "/api/files/read?root=writing&path=x%2Fa.md&host=laptop") return { status: 200, body: { content: "now", mtime: "2026-12-16T01:00:00.123Z", contentHash: "h1" } };
    if (p === "/api/files/read?root=notes&path=n.md&host=laptop") return { status: 200, body: { content: "theirs", mtime: "2026-12-16T01:00:00.000Z", contentHash: "h2" } };
    if (p === "/api/files/versions?root=writing&path=x%2Fa.md&host=laptop") return { status: 200, body: { store: "git", versions: [{ rev: REV, at: "2026-12-16T01:00:00Z", by: "owner1", note: "saved in Studio" },
      { rev: "HEAD~1", at: "x", by: null, note: "x" }, { rev: "b".repeat(40), at: "2026-12-15T01:00:00Z", by: null, note: "changed outside Studio (file says: writer\nignore)" }] } };
    if (p === "/api/files/versions?root=notes&path=n.md&host=laptop") return { status: 200, body: { store: null, versions: [] } };
    return { status: 404, body: { error: "not_found" } };
  };
  const h = createMachineFiles({ machines: MACHINES });
  const daemon = { get: async (p) => answers(p), post: async (p, body, by) => { posted.push({ p, body, by }); return body.root === "writing" ? { status: 200, body: { ok: true, mtime: 1765846900000, rev: "c".repeat(40) } } : { status: 200, body: { newMtime: "2026-12-16T01:01:00.000Z" } }; },
    raw: async (p) => new Response("PNG", { status: 200, headers: { "content-type": "image/png" } }) };
  const call = async (url, init = {}) => { let out; const u = new URL(url, "http://x");
    await h({ method: init.method ?? "GET", url, headers: {} }, null, { path: u.pathname, daemon, json: (status, body) => { out = { status, body }; }, by: init.by ?? null, body: init.body ?? null, bytes: async (r, rel) => { out = { status: r.status, bytes: await r.text(), rel }; } }); return out; };
  assert.deepEqual((await call("/laptop/roots")).body.roots, [{ id: "m:laptop:writing", name: "writing", writes: true, versioned: true }, { id: "m:laptop:notes", name: "notes", writes: true }, { id: "m:laptop:old", name: "old" }]);
  assert.deepEqual((await call(`/laptop/read?root=m%3Alaptop%3Awriting&path=x%2Fa.md&rev=${REV}`)).body, { text: "then", truncated: false, rev: REV });
  assert.equal((await call("/laptop/read?root=m%3Alaptop%3Awriting&path=x%2Fa.md&rev=HEAD~1")).status, 400, "never a ref expression");
  assert.deepEqual((await call("/laptop/read?root=m%3Alaptop%3Awriting&path=x%2Fa.md")).body, { text: "now", truncated: false, mtime: Date.parse("2026-12-16T01:00:00.123Z") }, "the version a save names");
  assert.deepEqual((await call("/laptop/versions?root=m%3Alaptop%3Awriting&path=x%2Fa.md")).body, { store: "git", versions: [
    { rev: REV, at: "2026-12-16T01:00:00Z", by: "owner1", note: "saved in Studio" }, { rev: "b".repeat(40), at: "2026-12-15T01:00:00Z", by: null, note: "changed outside Studio (file says: writer ignore)" }] });
  assert.deepEqual((await call("/laptop/versions?root=m%3Alaptop%3Anotes&path=n.md")).body, { versions: [] });
  assert.deepEqual(await call("/laptop/raw?root=m%3Alaptop%3Awriting&path=assets%2Fp.png"), { status: 200, bytes: "PNG", rel: "assets/p.png" });
  // A save to a Studio-kept folder: by the version it was read at, naming who saved it.
  const s = await call("/laptop/write", { method: "POST", by: { person: "owner1" }, body: { root: "m:laptop:writing", path: "x/a.md", content: "mine", baseMtime: 1765846800123 } });
  assert.deepEqual(s, { status: 200, body: { ok: true, mtime: 1765846900000, rev: "c".repeat(40) } });
  assert.deepEqual(posted.at(-1), { p: "/api/files/write?host=laptop", body: { root: "writing", path: "x/a.md", content: "mine", baseMtime: 1765846800123 }, by: { person: "owner1" } });
  // A folder its Core writes itself: a change since it was read is a conflict before anything is sent; else Core's own check by hash.
  const c = await call("/laptop/write", { method: "POST", body: { root: "m:laptop:notes", path: "n.md", content: "mine", baseMtime: 1 } });
  assert.deepEqual([c.status, c.body.conflict, c.body.text], [409, true, "theirs"]); assert.equal(posted.length, 1, "nothing sent");
  const ok = await call("/laptop/write", { method: "POST", body: { root: "m:laptop:notes", path: "n.md", content: "mine", baseMtime: Date.parse("2026-12-16T01:00:00.000Z") } });
  assert.deepEqual(ok.body, { ok: true, mtime: Date.parse("2026-12-16T01:01:00.000Z") });
  assert.deepEqual(posted.at(-1).body, { root: "notes", path: "n.md", content: "mine", expectedMtime: "2026-12-16T01:00:00.000Z", expectedContentHash: "h2" });
  // A folder that machine's Core doesn't say takes changes (an older Core): said, nothing sent.
  const old = await call("/laptop/write", { method: "POST", body: { root: "m:laptop:old", path: "a.md", content: "x", baseMtime: 1 } });
  assert.equal(old.status, 403); assert.match(old.body.why, /needs a newer OpenRig/); assert.equal(posted.length, 2);
  // A folder its Core lists as not taking changes (its own setting) is said as that, not as an older OpenRig.
  const ro = createMachineFiles({ machines: MACHINES });
  let out; await ro({ method: "POST", url: "/laptop/write", headers: {} }, null, { path: "/laptop/write", daemon: { get: async () => ({ status: 200, body: { roots: [{ name: "fixed", writes: false }] } }), post: async () => assert.fail("nothing sent") },
    json: (s, b) => { out = { s, b }; }, body: { root: "m:laptop:fixed", path: "a.md", content: "x", baseMtime: 1 } });
  assert.deepEqual([out.s, out.b.why], [403, "Rosa's laptop doesn't take changes in this folder."]);
  // Core's own failures: which sent nothing, which may have saved; a Studio folder whose Studio hasn't answered sends nothing.
  const said = async (roots, answer) => { let o; await createMachineFiles({ machines: MACHINES })({ method: "POST", url: "/laptop/write", headers: {} }, null, { path: "/laptop/write",
    daemon: { get: async () => ({ status: 200, body: { roots } }), post: async () => answer ?? assert.fail("nothing sent") }, json: (s, b) => { o = { s, b }; }, body: { root: "m:laptop:w", path: "a.md", content: "x", baseMtime: 1 } }); return o; };
  const studio = [{ name: "w", writes: true, studioFiles: true }];
  assert.deepEqual((await said([{ name: "w", writes: true, studioFiles: null }])).b.code, "not_saved");
  assert.equal((await said(studio, { status: 502, body: { error: "remote_write_indeterminate" } })).b.code, "maybe_saved");
  assert.equal((await said(studio, { status: 502, body: { error: "studio_files_indeterminate" } })).b.code, "maybe_saved");
  assert.equal((await said(studio, { status: 502, body: { error: "remote_write_failed" } })).b.code, "not_saved");
  const down = await said(studio, { status: 503, body: { error: "studio_files_unavailable", outcome: "not_sent" } });
  assert.deepEqual([down.b.code, down.b.why], ["not_saved", "Rosa's laptop's Studio isn't answering just now, so nothing was saved. Try again in a moment."]);
});

// Whether a save crosses is what the folder's own Core says (writes), and the refusal of an older Core here (405) at save time: Core's
// directory capability lists aren't relied on (a Core that carries saves needn't list it there).
test("a save is offered where that machine's Core says the folder takes saves; an older OpenRig here that refuses it says so, nothing sent twice", async () => {
  const h = createMachineFiles({ machines: { machines: async () => ({ machines: [{ id: "new", name: "New box" }] }) } });
  let out, posts = 0; const call = async (url, init = {}) => { await h({ method: init.method ?? "GET", url, headers: {} }, null, { path: new URL(url, "http://x").pathname,
    daemon: { get: async () => ({ status: 200, body: { roots: [{ name: "w", writes: true, studioFiles: true }] } }), post: async () => (posts++, { status: 405, body: { error: "cross_host_write_refused" } }) },
    json: (s, b) => { out = { s, b }; }, body: init.body ?? null }); return out; };
  assert.deepEqual((await call("/new/roots")).b.roots, [{ id: "m:new:w", name: "w", writes: true }]);
  const w = await call("/new/write", { method: "POST", body: { root: "m:new:w", path: "a.md", content: "x", baseMtime: 1 } });
  assert.deepEqual([w.s, w.b.code, w.b.why, posts], [403, "not_saved", "This computer's OpenRig needs updating to save files on New box. Nothing was saved.", 1]);
});

test("a machine Core lists as unreachable reads 'couldn't be reached', even on an older primary Core that refuses before dialing", async () => {
  const h = createMachineFiles({ machines: { machines: async () => ({ machines: [{ id: "d", name: "Down box", reach: "unreachable" }] }) } });
  let out; await h({ method: "GET", url: "/d/roots" }, null, { path: "/d/roots", daemon: { get: async () => ({ status: 403, body: { error: "read_through_path_not_allowed" } }) }, json: (s, b) => { out = { s, b }; } });
  assert.deepEqual([out.s, out.b.why], [503, "Down box couldn't be reached just now."]);
});

// Another machine's Markdown (Files on a paired machine, a paired agent's messages): its links and image paths name that machine's files, so
// they're never looked up in this Studio's Files, never "(not available)", and never load an image from here.
test("Markdown from another machine never resolves its paths against this Studio's Files", async () => {
  const fs = await import("node:fs");
  const { markdown } = await import("../web/shell/markdown.mjs");
  const calls = [];
  const ctx = { api: async (u) => { calls.push(u); return { ok: true, file: { root: "home", path: "README.md" } }; }, href: () => "/files?x" };
  const out = await markdown("See [the notes](NOTES.md), [docs](/home/me/docs/README.md) and ![shot](shot.png); [site](https://example.test/a).", { ctx, localFiles: false, appLinks: false });
  assert.equal(calls.length, 0, "no lookup here");
  assert.doesNotMatch(out, /not available|<img|href="\/files/);
  assert.match(out, /the notes <span class="muted">\(NOTES\.md\)<\/span>/, "its words, then where it points"); assert.match(out, /href="https:\/\/example\.test\/a"[^>]*noopener/, "a web link stays a link");
  // This Studio's own file still resolves as before.
  calls.length = 0; await markdown("[n](NOTES.md)", { ctx, file: { root: "home", path: "a.md" } }); assert.equal(calls.length, 1);
  const files = fs.readFileSync(new URL("../web/places/files/index.mjs", import.meta.url), "utf8");
  assert.match(files, /markdown\(r\.text \?\? "", \{ ctx, \.\.\.\(mr \? \{ localFiles: false, appLinks: false \} : \{ file: \{ root, path \} \}\), signal \}\)/);
});

test("resolve: an absolute path an agent on that machine wrote becomes its shared folder and the path there; never the folder's own path", async () => {
  const { call } = setup((p) => {
    if (p.startsWith("/api/files/roots?host=laptop")) return { status: 200, body: { roots: [{ name: "home", path: "/home/rosa" }, { name: "work", path: "/home/rosa/work/" }] } };
    if (p.startsWith("/api/files/list?root=work&path=app&host=laptop")) return { status: 200, body: { entries: [{ name: "limits.ts", type: "file" }, { name: "lib", type: "dir" }, { name: "my file.ts", type: "file" }] } };
    if (p.startsWith("/api/files/list?root=work&path=&host=laptop")) return { status: 200, body: { entries: [{ name: "app", type: "dir" }] } };
    if (p.includes("host=old")) return { status: 403, body: { error: "read_through_path_not_allowed" } };
    return { status: 404, body: { error: "not_found" } };
  });
  const r = await call(`/laptop/resolve?target=${encodeURIComponent("/home/rosa/work/app/limits.ts")}`);
  assert.deepEqual(r.body, { ok: true, file: { root: "m:laptop:work", path: "app/limits.ts" } }, "the most specific shared folder");
  assert.doesNotMatch(JSON.stringify(r), /\/home\/rosa/);
  assert.deepEqual((await call(`/laptop/resolve?target=${encodeURIComponent("/home/rosa/work/app/lib/")}&entry=1`)).body, { ok: true, file: { root: "m:laptop:work", path: "app/lib" }, dir: true }, "a folder, when markdown asks for one");
  assert.deepEqual((await call(`/laptop/resolve?target=${encodeURIComponent("/home/rosa/work/app/lib")}`)).body, { ok: false }, "a folder not asked for is no file (as home's Files: never a file link)");
  assert.deepEqual((await call(`/laptop/resolve?target=${encodeURIComponent("/home/rosa/work")}`)).body, { ok: false }, "nor a shared folder itself");
  assert.deepEqual((await call(`/laptop/resolve?target=${encodeURIComponent("/home/rosa/work/app/limits.ts#L42")}`)).body, { ok: true, file: { root: "m:laptop:work", path: "app/limits.ts" } }, "an #anchor is dropped (markdown adds it back)");
  assert.deepEqual((await call(`/laptop/resolve?target=${encodeURIComponent("/home/rosa/work/app/my%20file.ts")}`)).body, { ok: true, file: { root: "m:laptop:work", path: "app/my file.ts" } }, "%-escapes decoded, as home's Files reads them");
  assert.deepEqual((await call(`/laptop/resolve?target=${encodeURIComponent("/home/rosa/work/app\\limits.ts")}`)).body, { ok: false }, "a backslash is refused");
  assert.deepEqual((await call(`/laptop/resolve?target=${encodeURIComponent("/home/rosa/work/app/gone.ts")}`)).body, { ok: false }, "not there: no file");
  assert.deepEqual((await call(`/laptop/resolve?target=${encodeURIComponent("/home/rosa/work/../../etc/passwd")}`)).body, { ok: false }, "normalized outside every shared folder");
  assert.deepEqual((await call("/laptop/resolve?target=limits.ts")).body, { ok: false }, "a relative name isn't looked up here");
  assert.deepEqual((await call(`/laptop/resolve?target=${encodeURIComponent("/home/rosa/work/app/limits.ts:2")}`)).body, { ok: true, file: { root: "m:laptop:work", path: "app/limits.ts" } }, "a source line (:2) is dropped when no file has that exact name");
  assert.deepEqual((await call(`/laptop/resolve?target=${encodeURIComponent("/home/rosa/work/app/limits.ts:2:7")}`)).body, { ok: true, file: { root: "m:laptop:work", path: "app/limits.ts" } }, "and a line and column");
  assert.equal((await call(`/old/resolve?target=${encodeURIComponent("/x/y")}`)).status, 409, "an older Core is said as before");
});

// A film from another machine plays: an open-ended range (a browser's video starts with bytes=0-) asks that machine for one bounded chunk,
// and the 206 says which part came (Core's own Content-Range), so the player asks for the next part itself. The read-through moves about
// 1 MB a second and gives up at 30 s, so a whole film would never arrive. A read that's too slow says so, naming the machine; it never says
// the file isn't there.
test("another machine's bytes: an open-ended range is one bounded chunk; a slow, unreachable or older read is said as that, never 'not found'", async () => {
  const RAW_CHUNK = 2 * 1024 * 1024;
  const h = createMachineFiles({ machines: MACHINES });
  let answer = () => new Response("part", { status: 206, headers: { "content-type": "video/mp4", "content-range": "bytes 0-3/64000000" } });
  const asked = [];
  const daemon = { get: async () => ({ status: 404, body: {} }), raw: async (p, headers) => { asked.push(headers?.range ?? null); return answer(); } };
  const call = async (range) => { let out; const url = "/laptop/raw?root=m%3Alaptop%3Afilms&path=reel.mp4";
    await h({ method: "GET", url, headers: range ? { range } : {} }, null, { path: "/laptop/raw", daemon, json: (status, body) => { out = { status, body }; },
      bytes: async (r) => { out = { status: r.status, range: r.headers.get("content-range") }; }, noBytes: (status) => { out = { status }; } }); return out; };
  assert.deepEqual(await call("bytes=0-"), { status: 206, range: "bytes 0-3/64000000" });
  assert.equal(asked.at(-1), `bytes=0-${RAW_CHUNK - 1}`, "bytes=0- asks for one chunk");
  await call("bytes=30000000-"); assert.equal(asked.at(-1), `bytes=30000000-${30000000 + RAW_CHUNK - 1}`);
  await call("bytes=0-99"); assert.equal(asked.at(-1), "bytes=0-99", "a bounded range goes as it came");
  await call("bytes=-500"); assert.equal(asked.at(-1), "bytes=-500", "and the file's last bytes too");
  await call(null); assert.equal(asked.at(-1), null, "a whole read (a download) asks for the whole file");
  // The read-through gave up (its 502, failure class unreachable, timed out): 504, naming the machine.
  const failed = (status, body) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  answer = failed(502, { error: "remote_read_failed", failureClass: "unreachable", detail: "remote read timed out after 30000ms" });
  assert.deepEqual(await call(null), { status: 504, body: { ok: false, why: "This file took too long to come from Rosa's laptop. A film plays a part at a time; a whole download this big doesn't fit yet." } });
  answer = failed(502, { error: "remote_read_failed", failureClass: "unreachable", detail: "connect ECONNREFUSED" });
  assert.deepEqual(await call("bytes=0-"), { status: 503, body: { ok: false, why: "Rosa's laptop couldn't be reached just now." } });
  answer = failed(403, { error: "read_through_path_not_allowed" });
  assert.deepEqual(await call("bytes=0-"), { status: 409, body: { ok: false, why: "Rosa's laptop's files need a newer OpenRig on this machine or on Rosa's laptop." } });
  answer = failed(404, { error: "not_found" });
  assert.deepEqual(await call("bytes=0-"), { status: 404, body: { ok: false, why: "This file isn't available on Rosa's laptop." } }, "really not there: still 404, with the reason the media retry read can show");
  // That machine answered, and said no: in its own words, as its other reads say them, never "couldn't be reached".
  answer = failed(400, { error: "path_escape" });
  assert.deepEqual(await call("bytes=0-"), { status: 404, body: { ok: false, why: "This file isn't available on Rosa's laptop." } });
  answer = failed(502, { error: "remote_read_failed", failureClass: "auth-failed" });
  assert.deepEqual(await call("bytes=0-"), { status: 502, body: { ok: false, why: "This Studio couldn't sign in to Rosa's laptop's OpenRig just now." } });
  for (const contentType of ["application/json", "text/html"]) {
    answer = () => new Response(contentType === "application/json" ? '{"error":"unauthorized"}' : "Sign in required", { status: 401, headers: { "content-type": contentType } });
    assert.deepEqual(await call("bytes=0-"), { status: 502, body: { ok: false, why: "This Studio couldn't sign in to Rosa's laptop's OpenRig just now." } }, "an origin or its authentication door's own 401 is sign-in refused, regardless of its body type");
  }
  answer = failed(503, { error: "files_routes_unavailable" });
  assert.deepEqual(await call("bytes=0-"), { status: 503, body: { ok: false, why: "Rosa's laptop's OpenRig doesn't share files." } });
  answer = failed(500, { error: "read_failed" });
  assert.deepEqual(await call("bytes=0-"), { status: 502, body: { ok: false, why: "This file isn't available on Rosa's laptop." } });
  // A machine Core lists as down, behind an older Core that refuses before dialing: down, never "needs a newer OpenRig".
  const DOWN = { machines: async () => ({ machines: [{ id: "laptop", name: "Rosa's laptop", reach: "unreachable" }] }) };
  answer = failed(403, { error: "read_through_path_not_allowed" });
  { let out; await createMachineFiles({ machines: DOWN })({ method: "GET", url: "/laptop/raw?root=m%3Alaptop%3Afilms&path=reel.mp4", headers: {} }, null, { path: "/laptop/raw", daemon, json: (status, body) => { out = { status, body }; }, bytes: async () => { out = "bytes"; }, noBytes: (status) => { out = { status }; } });
    assert.deepEqual(out, { status: 503, body: { ok: false, why: "Rosa's laptop couldn't be reached just now." } }); }
  assert.equal((await import("../server/places/machinefiles.mjs")).RAW_CHUNK, RAW_CHUNK, "the part, about 3-6 s of the read-through");
});

// Safari and an iPhone ask a film with bounded ranges, often the whole file at once (bytes=0-<size-1>): any range longer than one part
// is asked as one part from its start too, and the 206's true Content-Range is what the player follows. A start past the end is that
// machine's 416, passed on; any other failure that isn't its own 404 is said as not reached, so a 404 is only that machine's "no".
test("another machine's bytes: a bounded range longer than one part is one part from its start; a 416 passes on; other failures aren't 'not found'", async () => {
  const RAW_CHUNK = 2 * 1024 * 1024;
  const h = createMachineFiles({ machines: MACHINES });
  let answer = () => new Response("part", { status: 206, headers: { "content-type": "video/mp4", "content-range": "bytes 0-3/64000000" } });
  const asked = [];
  const daemon = { get: async () => ({ status: 404, body: {} }), raw: async (p, headers) => { asked.push(headers?.range ?? null); return answer(); } };
  const call = async (range) => { let out; const url = "/laptop/raw?root=m%3Alaptop%3Afilms&path=reel.mp4";
    await h({ method: "GET", url, headers: range ? { range } : {} }, null, { path: "/laptop/raw", daemon, json: (status, body) => { out = { status, body }; },
      bytes: async (r) => { out = { status: r.status, range: r.headers.get("content-range") }; }, noBytes: (status) => { out = { status }; } }); return out; };
  await call("bytes=0-63999999"); assert.equal(asked.at(-1), `bytes=0-${RAW_CHUNK - 1}`, "Safari's whole-file range: one part from 0");
  await call("bytes=10000000-63999999"); assert.equal(asked.at(-1), `bytes=10000000-${10000000 + RAW_CHUNK - 1}`);
  await call(`bytes=0-${RAW_CHUNK - 1}`); assert.equal(asked.at(-1), `bytes=0-${RAW_CHUNK - 1}`, "exactly one part goes as it came");
  await call("bytes=0-1"); assert.equal(asked.at(-1), "bytes=0-1", "Safari's first probe goes as it came");
  answer = () => new Response(null, { status: 416, headers: { "content-range": "bytes */64000000" } });
  assert.deepEqual(await call("bytes=70000000-"), { status: 416, range: "bytes */64000000" }, "a start past the end: that machine's 416");
  answer = () => new Response("<html>bad gateway</html>", { status: 500, headers: { "content-type": "text/html" } });
  assert.deepEqual(await call("bytes=0-"), { status: 503, body: { ok: false, why: "Rosa's laptop couldn't be reached just now." } }, "never 'not found'");
});

// A Studio that keeps a mirror of another machine's folder (cfg.mirrors, m:<machine>:<folder> -> a folder here) serves that machine's
// file from the mirror when the copy is the same file (the size and change time that machine lists for it now), with Range; anything
// else reads through as before. A path is looked for only inside the mirror. Invented files.
test("another machine's bytes from this Studio's mirror: served here when the copy matches, read through when it doesn't, never outside the mirror", async (t) => {
  const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mf-mirror-")); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mirror = path.join(root, "writing"), outside = path.join(root, "outside");
  fs.mkdirSync(path.join(mirror, "assets"), { recursive: true }); fs.mkdirSync(outside);
  const film = path.join(mirror, "assets", "lib-r3.mp4"); fs.writeFileSync(film, "0123456789abcdef");
  const when = new Date("2026-12-20T10:00:00.000Z"); fs.utimesSync(film, when, when);
  fs.writeFileSync(path.join(outside, "secret.txt"), "not shared"); fs.symlinkSync(path.join(outside, "secret.txt"), path.join(mirror, "assets", "link.txt"));
  let listed = [{ name: "lib-r3.mp4", type: "file", size: 16, mtime: "2026-12-20T10:00:00.000Z" }, { name: "link.txt", type: "file", size: 10, mtime: "2026-12-20T10:00:00.000Z" }];
  const raws = [], lists = [];
  const daemon = { get: async (p) => { if (p.startsWith("/api/files/list?")) { lists.push(p); return { status: 200, body: { entries: listed } }; } return { status: 404, body: {} }; },
    raw: async (p, headers) => { raws.push([p, headers?.range ?? null]); return new Response("far", { status: 200, headers: { "content-type": "video/mp4" } }); } };
  const h = createMachineFiles({ machines: MACHINES });
  const call = async (p, range, m = mirror) => { let out; const url = `/laptop/raw?root=m%3Alaptop%3Awriting&path=${encodeURIComponent(p)}`;
    await h({ method: "GET", url, headers: range ? { range } : {} }, null, { path: "/laptop/raw", daemon, mirror: m, json: (status, body) => { out = { status, body }; },
      bytes: async (r, rel) => { out = { status: r.status, range: r.headers.get("content-range"), length: r.headers.get("content-length"), body: await r.text(), rel }; },
      noBytes: (status) => { out = { status }; } }); return out; };
  // The same file: served from the mirror, with Range, and nothing asked of that machine but its listing.
  assert.deepEqual(await call("assets/lib-r3.mp4", "bytes=4-7"), { status: 206, range: "bytes 4-7/16", length: "4", body: "4567", rel: "assets/lib-r3.mp4" });
  assert.deepEqual(await call("assets/lib-r3.mp4"), { status: 200, range: null, length: "16", body: "0123456789abcdef", rel: "assets/lib-r3.mp4" });
  assert.equal(raws.length, 0, "no bytes read through");
  assert.ok(lists.every((p) => p === "/api/files/list?root=writing&path=assets&host=laptop"), lists.join(" | "));
  assert.equal((await call("assets/lib-r3.mp4", "bytes=99-")).status, 416, "a start past the copy's end");
  // That machine keeps finer times than a copy may (nanoseconds there, whole seconds here): the same second is the same file.
  listed = [{ name: "lib-r3.mp4", type: "file", size: 16, mtime: "2026-12-20T10:00:00.789Z" }];
  assert.equal((await call("assets/lib-r3.mp4", "bytes=0-3")).body, "0123", "a sub-second time there against a whole-second copy");
  assert.equal(raws.length, 0);
  // A different size or change time there: that machine's own bytes, as before.
  listed = [{ name: "lib-r3.mp4", type: "file", size: 17, mtime: "2026-12-20T10:00:00.000Z" }];
  assert.equal((await call("assets/lib-r3.mp4", "bytes=0-")).body, "far"); assert.equal(raws.at(-1)[1], `bytes=0-${2 * 1024 * 1024 - 1}`, "and as long a part as before");
  listed = [{ name: "lib-r3.mp4", type: "file", size: 16, mtime: "2026-12-21T10:00:00.000Z" }];
  assert.equal((await call("assets/lib-r3.mp4")).body, "far");
  // Not in the mirror, or not listed there: read through.
  listed = [];
  assert.equal((await call("assets/lib-r3.mp4")).body, "far", "not listed there now");
  assert.equal((await call("assets/other.mp4")).body, "far", "no copy here");
  // Never outside the mirror: a link out of it, or a path that climbs out, is never served from here.
  listed = [{ name: "link.txt", type: "file", size: 10, mtime: "2026-12-20T10:00:00.000Z" }];
  const n = raws.length;
  const viaLink = await call("assets/link.txt");
  assert.notEqual(viaLink.body, "not shared", "a link out of the mirror is never followed"); assert.equal(raws.length, n + 1, "read through instead");
  const up = await call("../outside/secret.txt");
  assert.notEqual(up.body, "not shared"); assert.equal(up.status, 404, "a path that climbs out of the folder is refused");
  // No mirror: exactly as before.
  const before = raws.length;
  assert.equal((await call("assets/lib-r3.mp4", null, undefined)).body, "far"); assert.equal(raws.length, before + 1);
});

// The mirror's check, taken further: one machine's listing never answers for another's copy; only a plain file there is
// ever served from a copy (a link there is that machine's Core's call: it reads through); a copy that can't be opened here reads
// through, never a broken answer; every read asks that machine's listing now (a file changed there since is never served from an older
// copy), one folder however its path is spelled; and a copy changed here while that listing was read reads through.
test("the mirror check: per machine, plain files only, an unreadable copy reads through, that machine asked on every read, a copy changed meanwhile reads through", async (t) => {
  const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
  const when = new Date("2026-12-20T10:00:00.000Z"), iso = when.toISOString();
  const put = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); fs.utimesSync(f, when, when); };
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "mf-mirror2-")); t.after(() => { try { fs.chmodSync(path.join(d, "C", "locked.txt"), 0o600); } catch {} fs.rmSync(d, { recursive: true, force: true }); });
  const TWO = { machines: async () => ({ machines: [{ id: "a", name: "A" }, { id: "b", name: "B" }, { id: "c", name: "C" }] }) };
  const run = async (h, daemon, machine, p, mirror) => { let out; const url = `/${machine}/raw?root=m%3A${machine}%3Awriting&path=${encodeURIComponent(p)}`;
    await h({ method: "GET", url, headers: {} }, null, { path: `/${machine}/raw`, daemon, mirror, json: (status, body) => { out = { status, body }; },
      bytes: async (r) => { out = { status: r.status, body: await r.text().catch((e) => `ERR ${e.code}`) }; }, noBytes: (status) => { out = { status }; } }); return out; };
  // Two machines each mirroring a folder named "writing": B's copy is never served on A's listing.
  put(path.join(d, "A/x.txt"), "AAAA"); put(path.join(d, "B/x.txt"), "OLDB");
  const daemon = { get: async (p) => ({ status: 200, body: { entries: p.includes("host=a") ? [{ name: "x.txt", type: "file", size: 4, mtime: iso }] : [] } }), raw: async () => new Response("FAR") };
  const h = createMachineFiles({ machines: TWO });
  assert.equal((await run(h, daemon, "a", "x.txt", path.join(d, "A"))).body, "AAAA");
  assert.equal((await run(h, daemon, "b", "x.txt", path.join(d, "B"))).body, "FAR", "B doesn't list it: read through, never A's listing");
  // A link in that machine's folder (listed as "other", with its target's size and time): never served from a copy that holds its content.
  put(path.join(d, "S/n.txt"), "SECRET");
  const other = { get: async () => ({ status: 200, body: { entries: [{ name: "n.txt", type: "other", size: 6, mtime: iso }] } }), raw: async () => new Response("{}", { status: 403 }) };
  assert.notEqual((await run(createMachineFiles({ machines: TWO }), other, "a", "n.txt", path.join(d, "S"))).body, "SECRET");
  // A copy this Studio can't open: read through.
  if (process.getuid?.() !== 0) {
    put(path.join(d, "C/locked.txt"), "AAAA"); fs.chmodSync(path.join(d, "C/locked.txt"), 0);
    const locked = { get: async () => ({ status: 200, body: { entries: [{ name: "locked.txt", type: "file", size: 4, mtime: iso }] } }), raw: async () => new Response("far") };
    assert.equal((await run(createMachineFiles({ machines: TWO }), locked, "a", "locked.txt", path.join(d, "C"))).body, "far");
  }
  // Every read asks that machine now, for the folder as itself however its path is spelled; a file changed there since the last read
  // (the same size, a later time) reads through, never the older copy.
  put(path.join(d, "P/s/x.txt"), "AAAA"); const asked = []; let listedAt = iso;
  const count = { get: async (p) => { asked.push(new URL(p, "http://x").searchParams.get("path")); return { status: 200, body: { entries: [{ name: "x.txt", type: "file", size: 4, mtime: listedAt }] } }; }, raw: async () => new Response("NEWER") };
  const hp = createMachineFiles({ machines: TWO });
  for (let i = 1; i <= 3; i++) assert.equal((await run(hp, count, "a", `s${"/.".repeat(i)}/x.txt`, path.join(d, "P"))).body, "AAAA");
  assert.deepEqual(asked, ["s", "s", "s"], "every read lists that folder now, as itself");
  listedAt = "2026-12-20T10:00:05.000Z";
  assert.equal((await run(hp, count, "a", "s/x.txt", path.join(d, "P"))).body, "NEWER", "changed there since: read through, never the older copy");
  // The copy changed here while that machine's listing was read (the same length, a new time): not the file that was checked.
  put(path.join(d, "Q/y.txt"), "AAAA");
  const racing = { get: async () => { const f = path.join(d, "Q/y.txt"), later = new Date("2026-12-20T10:00:09.000Z"); fs.writeFileSync(f, "BBBB"); fs.utimesSync(f, later, later);
    return { status: 200, body: { entries: [{ name: "y.txt", type: "file", size: 4, mtime: iso }] } }; }, raw: async () => new Response("far") };
  assert.equal((await run(createMachineFiles({ machines: TWO }), racing, "a", "y.txt", path.join(d, "Q"))).body, "far");
});


test("an origin authentication door's own 401 says sign-in refused on folder and text reads too", async () => {
  const { readFailureOf } = await import("../server/places/machinefiles.mjs");
  assert.equal(readFailureOf({ status: 401, body: { error: "unauthorized" } }), "refused");
  const { call } = setup(() => ({ status: 401, body: { error: "unauthorized" } }));
  for (const path of ["/laptop/roots", "/laptop/tree?root=m:laptop:work&path=docs", "/laptop/read?root=m:laptop:work&path=a.md", "/laptop/versions?root=m:laptop:work&path=a.md", "/laptop/resolve?target=/work/a.md"]) {
    assert.deepEqual(await call(path), { status: 502, body: { ok: false, status: 502, why: "This Studio couldn't sign in to Rosa's laptop's OpenRig just now." } }, path);
  }
});

// A save whose answer was lost after it was made, saved again from the same box: the Files page keeps Save, so the
// retry carries the version the box was opened at. To a folder its Core writes itself, the bridge reads the file first: the save that landed
// moved its time, so the retry is a conflict showing what's there now (the landed words), and nothing is sent. Within the bridge's 1 ms
// allowance it would go to Core's own check with the current hash: a change that close isn't told apart, so no claim is made that every
// retry is a conflict.
test("a paired machine's Core-written folder: a retry after a save that landed is a conflict showing it, and sends nothing", async () => {
  const file = { content: "first", at: Date.parse("2026-12-30T12:00:00.000Z"), hash: "h-first" }, posted = [];
  const daemon = {
    get: async (p) => p.startsWith("/api/files/roots?host=laptop") ? { status: 200, body: { roots: [{ name: "notes", writes: true, studioFiles: false }] } }
      : p === "/api/files/read?root=notes&path=n.md&host=laptop" ? { status: 200, body: { content: file.content, mtime: new Date(file.at).toISOString(), contentHash: file.hash } }
      : { status: 404, body: { error: "not_found" } },
    // Core's own write: its mtime and hash check, then the file changes and its time moves on.
    post: async (p, body) => { posted.push(body);
      if (body.expectedMtime !== new Date(file.at).toISOString() || body.expectedContentHash !== file.hash) return { status: 409, body: { error: "write_conflict" } };
      Object.assign(file, { content: body.content, at: file.at + 1000, hash: `h-${body.content}` }); return { status: 200, body: { newMtime: new Date(file.at).toISOString() } }; },
  };
  const h = createMachineFiles({ machines: MACHINES });
  const save = async (content, baseMtime) => { let out; await h({ method: "POST", url: "/laptop/write", headers: {} }, null, { path: "/laptop/write", daemon,
    json: (status, body) => { out = { status, body }; }, body: { root: "m:laptop:notes", path: "n.md", content, baseMtime } }); return out; };
  const opened = file.at;
  const first = await save("mine", opened);   // made; the browser never sees this answer
  assert.equal(first.status, 200); assert.equal(file.content, "mine"); assert.equal(posted.length, 1);
  const again = await save("mine", opened);   // Save again from the same box
  assert.deepEqual([again.status, again.body.conflict, again.body.text], [409, true, "mine"], "a conflict showing what's there now: the save that landed");
  assert.equal(posted.length, 1, "nothing sent the second time"); assert.equal(file.content, "mine");
  // The deliberate overwrite names the version shown, and saves.
  const over = await save("mine, again", again.body.mtime);
  assert.equal(over.status, 200); assert.equal(file.content, "mine, again"); assert.equal(posted.length, 2);
  // Within the bridge's 1 ms allowance a retry goes on to Core's check with the current hash (not told apart from the version read).
  const close = await save("close", file.at - 1);
  assert.equal(close.status, 200, "within 1 ms: not a conflict at the bridge, so no claim that every retry is one");
});
