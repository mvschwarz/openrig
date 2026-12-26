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

test("a refused answer for a file's bytes releases Core's body, so its far read isn't left open", async () => {
  let cancelled = false;
  const body = new ReadableStream({ pull(c) { c.enqueue(new TextEncoder().encode("error body")); }, cancel() { cancelled = true; } }, { highWaterMark: 0 });
  const h = createMachineFiles({ machines: MACHINES });
  const daemon = { get: async (p) => (p.startsWith("/api/files/roots?host=laptop") ? { status: 200, body: { roots: [{ name: "writing" }] } } : { status: 404, body: {} }),
    raw: async () => new Response(body, { status: 500, headers: { "content-type": "application/json" } }) };
  let ended = null;
  const res = { writeHead(code) { ended = code; }, end() {} };
  await h({ method: "GET", url: "/laptop/raw?root=m%3Alaptop%3Awriting&path=a.mp4", headers: {} }, res,
    { path: "/laptop/raw", daemon, json: () => {}, bytes: async () => { throw new Error("not reached"); } });
  assert.equal(ended, 404);
  assert.equal(cancelled, true);
});
