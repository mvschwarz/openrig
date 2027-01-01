// A builder wrote index.html in the folder its team was launched in, and its conversation
// said "index.html (not available)". A conversation's bare file mention is the agent's own: read from its working folder (Core's seat cwd),
// within the most specific Files root that holds it.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createHost, filesBridge, seatFolder } from "../server/host.mjs";
import { resolveFileReference } from "../server/file-reference.mjs";
import { markdown } from "../web/shell/markdown.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";

const HOST = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
const AGENTS = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");

test("the seat's folder sits in the most specific root that holds it; outside every root, none", () => {
  const roots = { home: "/home/owner", project: "/home/owner/.openrig/workspace", media: "/srv/media" };
  assert.deepEqual(seatFolder(roots, "/home/owner/orchard/project"), { root: "home", path: "orchard/project" });
  assert.deepEqual(seatFolder(roots, "/home/owner/.openrig/workspace/shop"), { root: "project", path: "shop" }, "the workspace, not home");
  assert.deepEqual(seatFolder(roots, "/home/owner/.openrig/workspace"), { root: "project", path: "" });
  assert.equal(seatFolder(roots, "/home/ownerx/p"), null, "a sibling folder whose name starts the same isn't inside");
  assert.equal(seatFolder(roots, "/tmp/elsewhere"), null);
  assert.equal(seatFolder(roots, "relative/dir"), null);
  assert.equal(seatFolder(roots, null), null);
});

test("from the seat's folder, a bare name finds the agent's file; without it, the first root's lookup misses", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seat-file-")), ws = path.join(dir, "workspace"), proj = path.join(dir, "orchard", "project");
  fs.mkdirSync(ws, { recursive: true }); fs.mkdirSync(proj, { recursive: true }); fs.writeFileSync(path.join(proj, "index.html"), "<h1>Bikes</h1>");
  const roots = { project: ws, home: dir };
  assert.equal(resolveFileReference(roots, "index.html"), null, "before: the first root (the workspace) has no index.html");
  const at = /** @type {{ root: string, path: string }} */ (seatFolder(roots, proj));
  assert.deepEqual(resolveFileReference(roots, "index.html", { root: at.root, path: at.path ? `${at.path}/.` : "." }), { root: "home", path: "orchard/project/index.html" });
  assert.equal(resolveFileReference(roots, "../../../etc/passwd", { root: at.root, path: `${at.path}/.` }), null, "containment holds");
});

test("the host reads the seat's folder only for a conversation's resolve with no root; the conversation names its agent", () => {
  assert.ok(HOST.includes('if (p === "/api/studio/files/resolve" && files && url.searchParams.get("seat") && !url.searchParams.get("root")) {'));
  assert.ok(HOST.includes('const folder = await seatCwdOf(daemon, cfg, String(url.searchParams.get("seat"))).catch(() => null);'));
  assert.equal(AGENTS.split("toFile, seat: a.seat ?? a.id").length - 1, 2, "both conversation renders pass the agent (any options after it, such as pathLinks)");
});

test("markdown sends the seat with a link's lookup only when there's no file context", async () => {
  const asked = [];
  const ctx = { href: () => "/files/x", api: async (u) => { asked.push(u); return { ok: false }; } };
  await markdown("See [the page](index.html).", { ctx, seat: "dev-build@starter" });
  await markdown("See [the page](index.html).", { ctx, seat: "dev-build@starter", file: { root: "project", path: "a/SPEC.md" } });
  assert.match(asked[0], /[?&]seat=dev-build%40starter/);
  assert.doesNotMatch(asked[1], /seat=/, "missed in the agent's folder: asked once more, from the Files roots");
  assert.doesNotMatch(asked[2], /seat=/, "a file's own links read from the file");
  assert.match(asked[2], /[?&]root=project/);
  assert.equal(asked.length, 3, "a file's own link isn't asked twice");
});

// A lead (with "what + Studio link") linked [Crumb Corner page](bakery-site/crumb-corner/index.html) as Files names
// it, while its own folder was elsewhere, and the Conversation read "Crumb Corner page (not available)". Not in the agent's folder, a link
// is looked up from the Files roots, as Files shows it.
test("a link that isn't in the agent's own folder is found from the Files roots; still nothing when neither has it", async () => {
  const asked = [];
  const ctx = { href: (t) => `/files?root=${t.file?.root}&path=${t.file?.path}`, api: async (u) => {
    asked.push(u);
    return /seat=/.test(u) ? { ok: false, why: "Not found." } : /bakery-site/.test(u) ? { ok: true, file: { root: "project", path: "bakery-site/crumb-corner/index.html" } } : { ok: false } } };
  const h = await markdown("Ready: [Crumb Corner page](bakery-site/crumb-corner/index.html).", { ctx, seat: "lead@kernel", toFile: (f) => `/files/${f.root}/${f.path}` });
  assert.match(h, /<a class="lnkin" href="\/files\/project\/bakery-site\/crumb-corner\/index\.html">Crumb Corner page<\/a>/);
  assert.doesNotMatch(h, /not available/);
  assert.deepEqual(asked.map((u) => /seat=/.test(u)), [true, false], "the agent's folder first, then the Files roots");
  const none = await markdown("See [notes](nowhere/notes.md).", { ctx, seat: "lead@kernel", toFile: (f) => `/files/${f.root}/${f.path}` });
  assert.match(none, /not available/, "found nowhere: said so");
});

test("a known seat outside Files never links another folder's same-named README", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seat-files-selection-"));
  t.after(() => { _closeStores(); _resetAgents(); fs.rmSync(dir, { recursive: true, force: true }); });
  const selected = path.join(dir, "selected"), excluded = path.join(dir, "agent");
  for (const folder of [selected, excluded]) fs.mkdirSync(folder);
  fs.writeFileSync(path.join(selected, "README.md"), "Selected folder's notes");
  fs.writeFileSync(path.join(excluded, "README.md"), "Agent's own notes");
  fs.mkdirSync(path.join(selected, "pottery-site", "muddy-paws"), { recursive: true });
  fs.writeFileSync(path.join(selected, "pottery-site", "muddy-paws", "index.html"), "<h1>Muddy Paws</h1>");
  const cfg = { port: 0, origins: [], roots: { selected, agent: excluded }, filesRoots: { selected }, apps: [], owner: null,
    writes: false, daemon: "http://seat-files.invalid", dataDir: path.join(dir, "data") };
  const handler = await createHost(cfg, { files: filesBridge(cfg, 1), fetchImpl: async (url) => {
    const p = new URL(url).pathname;
    return Response.json(p === "/api/rigs" ? [{ id: "fixture" }] : p === "/api/rigs/fixture/nodes"
      ? [{ canonicalSessionName: "builder@fixture", runtime: "codex", cwd: excluded }] : {}, { status: p === "/api/rigs" || p === "/api/rigs/fixture/nodes" ? 200 : 404 });
  } });
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  cfg.port = server.address().port;
  const base = `http://127.0.0.1:${cfg.port}`, asked = [];
  const ctx = { href: () => "/files", api: async (url) => { asked.push(url); return (await fetch(base + url)).json(); } };
  const answer = await fetch(`${base}/api/studio/files/resolve?target=README.md&seat=builder%40fixture`);
  assert.equal(answer.status, 404);
  assert.deepEqual(await answer.json(), { ok: false, code: "outside_files", why: "That isn't in this machine's files." });
  const html = await markdown("See [my notes](README.md).", { ctx, seat: "builder@fixture", toFile: (f) => `/files/${f.root}/${f.path}` });
  assert.doesNotMatch(html, /href=/, "the other folder's README must never open");
  assert.match(html, /not available/);
  assert.equal(asked.length, 1, "the page keeps the known-outside answer");
  asked.length = 0;
  const fragment = await markdown("See [my notes](README.md#a/b).", { ctx, seat: "builder@fixture", toFile: (f) => `/files/${f.root}/${f.path}` });
  assert.doesNotMatch(fragment, /href=/, "a slash in a fragment does not name a folder");
  assert.equal(asked.length, 1);
  asked.length = 0;
  const qualified = await markdown("See [Pottery page](pottery-site/muddy-paws/index.html).", { ctx, seat: "builder@fixture", toFile: (f) => `/files/${f.root}/${f.path}` });
  assert.match(qualified, /href="\/files\/selected\/pottery-site\/muddy-paws\/index\.html"/);
  assert.doesNotMatch(qualified, /not available/);
  assert.deepEqual(asked.map((url) => /seat=/.test(url)), [true, false], "a folder-qualified mention retries from Files roots");
  const unknown = await ctx.api("/api/studio/files/resolve?target=README.md&seat=unknown%40fixture");
  assert.deepEqual(unknown, { file: { root: "selected", path: "README.md" } }, "unknown cwd keeps today's fallback");
  const absolute = await ctx.api(`/api/studio/files/resolve?target=${encodeURIComponent(path.join(selected, "README.md"))}&seat=builder%40fixture`);
  assert.deepEqual(absolute, { file: { root: "selected", path: "README.md" } }, "an explicit absolute path still names its selected file");
});

test("markdown does not retry a known seat outside Files without its seat", async () => {
  const asked = [];
  const ctx = { href: () => "/files", api: async (url) => {
    asked.push(url);
    return /seat=/.test(url) ? { ok: false, code: "outside_files", why: "That isn't in this machine's files." }
      : { file: { root: "selected", path: "README.md" } };
  } };
  const html = await markdown("See [my notes](README.md).", { ctx, seat: "builder@fixture", toFile: (f) => `/files/${f.root}/${f.path}` });
  assert.equal(asked.length, 1);
  assert.doesNotMatch(html, /href=/);
  assert.match(html, /not available/);
});
