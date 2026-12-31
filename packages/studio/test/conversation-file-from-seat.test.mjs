// A builder wrote index.html in the folder its team was launched in, and its conversation
// said "index.html (not available)". A conversation's bare file mention is the agent's own: read from its working folder (Core's seat cwd),
// within the most specific Files root that holds it.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { seatFolder } from "../server/host.mjs";
import { resolveFileReference } from "../server/file-reference.mjs";
import { markdown } from "../web/shell/markdown.mjs";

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
  assert.ok(HOST.includes('const at = seatFolder(localFilesRoots(cfg), await seatCwdOf(daemon, cfg, String(url.searchParams.get("seat"))).catch(() => null));'));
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
