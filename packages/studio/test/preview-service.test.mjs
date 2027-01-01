// Preview what your team builds: Studio's two preview routes, mounted in the host. The list names each worktree's preview by project
// and branch, with its state, and never a port; "open" gives that preview's own origin and a ticket, an honest reason when it can't, and
// never another worktree. The page's frame-src admits exactly the slot origins. Invented folders and ports.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { createHost, pageSec, loadConfig } from "../server/host.mjs";
import { previewService, PREVIEW_API_WORDS } from "../server/preview-service.mjs";

function world(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "prev-svc-"))), data = fs.mkdtempSync(path.join(os.tmpdir(), "prev-data-"));
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(data, { recursive: true, force: true }); });
  for (const d of ["shed", "wt/shed-quote"]) fs.mkdirSync(path.join(root, d), { recursive: true });
  fs.writeFileSync(path.join(root, "shed", "package.json"), JSON.stringify({ name: "shed-site" }));
  const running = { main: 3000, quote: 3001 };
  const listeners = async () => [
    ...(running.main ? [{ port: running.main, pid: 1, cwd: path.join(root, "shed"), cmd: "next dev" }] : []),
    ...(running.quote ? [{ port: running.quote, pid: 2, cwd: path.join(root, "wt", "shed-quote"), cmd: "next dev", ...(running.quoteOpen ? { open: true } : {}) }] : []),
    { port: 9440, pid: 3, cwd: path.join(root, "shed"), cmd: "node studio" }];
  const git = async (dir) => dir.includes("shed-quote") ? { top: path.join(root, "wt", "shed-quote"), branch: "feature/quote", repo: "shed", main: path.join(root, "shed") }
    : { top: path.join(root, "shed"), branch: "main", repo: "shed", main: path.join(root, "shed") };
  return { root, data, running, listeners, git };
}
const req = (p) => ({ method: "GET", url: p });
const route = (svc, p) => svc.route(req(p), new URL(p, "http://127.0.0.1"));

test("the list: each worktree once, by project and branch, with its state and its Studio link; never a port or the machine's paths", async (t) => {
  const w = world(t);
  const svc = previewService({ port: 9440, frontDoor: "desk", roots: { work: w.root }, dataDir: w.data, daemon: "http://127.0.0.1:7433" }, { listeners: w.listeners, git: w.git, everyMs: 0, key: crypto.randomBytes(32) });
  const r = await route(svc, "/api/studio/previews");
  assert.equal(r.status, 200); assert.equal(r.body.ready, true);
  assert.deepEqual(r.body.previews.map((p) => [p.id, p.label, p.state, p.folder, p.link]), [
    ["shed-site/main", "shed-site · main", "running", "shed", "/apps/preview/shed-site/main"],
    ["shed-site/feature-quote", "shed-site · feature/quote", "running", "wt/shed-quote", "/apps/preview/shed-site/feature-quote"]]);
  assert.ok(!JSON.stringify(r.body).includes("3000") && !JSON.stringify(r.body).includes(w.root), "no port, no absolute path");
  assert.ok(r.body.previews.every((p) => !p.open), "on this machine's own address: nothing more to say");
  w.running.quoteOpen = true;
  const o = await route(svc, "/api/studio/previews");
  assert.deepEqual(o.body.previews.map((p) => [p.id, p.open ?? false]), [["shed-site/main", false], ["shed-site/feature-quote", true]], "started on every address (--host 0.0.0.0): Studio says it's open outside Studio too");
  w.running.main = null;
  const s = await route(svc, "/api/studio/previews");
  assert.deepEqual(s.body.previews.map((p) => [p.id, p.state]), [["shed-site/main", "stopped"], ["shed-site/feature-quote", "running"]], "a stopped one stays, by name");
});

test("open: the preview's own slot and a ticket; a stopped one still opens ITS slot; unknown, not set up and bad ids say so", async (t) => {
  const w = world(t);
  const cfg = { port: 9440, frontDoor: "desk", roots: { work: w.root }, dataDir: w.data };
  const svc = previewService(cfg, { listeners: w.listeners, git: w.git, everyMs: 0, key: crypto.randomBytes(32) });
  const a = await route(svc, "/api/studio/previews/shed-site/main/open?to=/quote");
  assert.equal(a.status, 200); assert.equal(a.body.origin, "http://127.0.0.1:9481");
  assert.match(a.body.to, /^http:\/\/127\.0\.0\.1:9481\/_openrig\/preview-enter\?t=[^&]+&to=%2Fquote$/);
  const b = await route(svc, "/api/studio/previews/shed-site/feature-quote/open");
  assert.equal(b.body.origin, "http://127.0.0.1:9482", "the other worktree, its own origin");
  w.running.main = null;
  const st = await route(svc, "/api/studio/previews/shed-site/main/open");
  assert.equal(st.status, 200); assert.equal(st.body.preview.state, "stopped"); assert.equal(st.body.origin, "http://127.0.0.1:9481", "its own slot, which says it's stopped");
  assert.deepEqual((await route(svc, "/api/studio/previews/nope/gone/open")).body, { ok: false, why: PREVIEW_API_WORDS.unknown });
  assert.equal((await route(svc, "/api/studio/previews/..%2Fetc/x/open")).status, 404);
  const unset = previewService({ ...cfg, frontDoor: null }, { listeners: w.listeners, git: w.git, everyMs: 0, key: crypto.randomBytes(32) });
  const n = await route(unset, "/api/studio/previews/shed-site/feature-quote/open");
  assert.equal(n.status, 503); assert.equal(n.body.why, PREVIEW_API_WORDS.not_set_up, "a Studio not marked desk with no slot list says so, never a loopback URL");
  assert.equal((await route(unset, "/api/studio/previews")).body.ready, false);
  assert.equal(await route(svc, "/api/studio/previewsx"), null, "anything else isn't the service's");
});

test("discovery is shared: many requests within its interval cost one look", async (t) => {
  const w = world(t); let looks = 0;
  const svc = previewService({ port: 9440, frontDoor: "desk", roots: { work: w.root }, dataDir: w.data }, { listeners: async () => { looks++; return w.listeners(); }, git: w.git, everyMs: 60_000 });
  await Promise.all(Array.from({ length: 20 }, () => route(svc, "/api/studio/previews")));
  assert.equal(looks, 1);
});

test("a first look with no roots doesn't end discovery: roots added later (without a restart) are looked at, and their previews listed", async (t) => {
  const w = world(t), cfg = { port: 9440, frontDoor: "desk", roots: {}, dataDir: w.data };
  const svc = previewService(cfg, { listeners: w.listeners, git: w.git, everyMs: 0 });
  assert.deepEqual(await svc.refresh(), [], "no roots yet: nothing to list");
  cfg.roots = { work: w.root };   // Core adds a team folder while Studio runs
  const later = await svc.refresh();
  assert.deepEqual(later.map((p) => p.branch).sort(), ["feature/quote", "main"], "the new root's previews, on the next look");
});

test("mounted: a desk Studio serves the list, and its page admits exactly the four slot origins in frame-src", async (t) => {
  const w = world(t);
  const cfg = { port: 9440, frontDoor: "desk", daemon: "http://daemon.invalid", bearer: "", workspace: "W", lead: null, customer: null, owner: { name: "Owner" }, writes: false, appsRoot: null, roots: { work: w.root }, origins: [], dataDir: null };
  const previews = previewService(cfg, { listeners: w.listeners, git: w.git, everyMs: 0, key: crypto.randomBytes(32) });
  const h = await createHost(cfg, { previews }); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => { s.closeAllConnections(); s.close(); h.close?.(); });
  cfg.origins.push(`http://127.0.0.1:${s.address().port}`);   // the address this test reaches it at (fetch can't set Host)
  const res = await fetch(`http://127.0.0.1:${s.address().port}/api/studio/previews`); const j = await res.json();
  assert.equal(res.status, 200, JSON.stringify(j));
  assert.deepEqual(j.previews.map((p) => p.id), ["shed-site/main", "shed-site/feature-quote"]);
  cfg.origins.length = 0;
  const fs_ = pageSec(cfg)["content-security-policy"].match(/frame-src [^;]*/)[0];
  // Each slot at both of its loopback names (127.0.0.1, and localhost for a Studio opened at localhost), and nothing else.
  assert.equal(fs_, "frame-src 'self' " + [9481, 9482, 9483, 9484].map((p) => `http://127.0.0.1:${p} http://localhost:${p}`).join(" "));
  assert.match(pageSec({ ...cfg, frontDoor: null, previews: { slots: [{ port: 7524, origin: "https://p1.example.test" }] } })["content-security-policy"], /frame-src 'self' https:\/\/p1\.example\.test;/, "a configured slot list: exactly its slot origins");
  assert.match(pageSec({ ...cfg, frontDoor: null })["content-security-policy"], /frame-src 'self';/, "no slots, nothing widens");
});

test("another device: sharing is per preview, so an unshared one never blocks a shared one", async (t) => {
  const w = world(t);
  const base = { port: 9440, frontDoor: "desk", roots: { work: w.root }, dataDir: w.data, origins: ["https://machine.example.ts.net"] };
  const svc = previewService(base, { listeners: w.listeners, git: w.git, everyMs: 0, key: crypto.randomBytes(32) });
  const at = (svc, p, host) => svc.route({ method: "GET", url: p, headers: { host } }, new URL(p, "http://x"));
  const o = await at(svc, "/api/studio/previews/shed-site/main/open", "machine.example.ts.net");
  assert.equal(o.status, 409);
  assert.equal(o.body.why, PREVIEW_API_WORDS.not_here);
  assert.deepEqual(o.body.here.share, ["tailscale serve --bg --https=9481 http://127.0.0.1:9481"], "only this preview needs sharing");
  const other = await at(svc, "/api/studio/previews/shed-site/feature-quote/open", "machine.example.ts.net");
  assert.deepEqual(other.body.here.share, ["tailscale serve --bg --https=9482 http://127.0.0.1:9482"]);
  const shared = previewService({ ...base, previews: { slots: [{ port: 9481, origin: "http://127.0.0.1:9481", origins: ["http://127.0.0.1:9481", "https://machine.example.ts.net:9481"] }] } },
    { listeners: w.listeners, git: w.git, everyMs: 0, key: crypto.randomBytes(32) });
  const s2 = await at(shared, "/api/studio/previews/shed-site/main/open", "machine.example.ts.net");
  assert.equal(s2.status, 200); assert.equal(s2.body.origin, "https://machine.example.ts.net:9481");
  assert.equal((await at(shared, "/api/studio/previews/shed-site/feature-quote/open", "machine.example.ts.net")).status, 409);
  const cards = (await at(shared, "/api/studio/previews", "machine.example.ts.net")).body.previews;
  assert.equal(cards.find(p => p.id === "shed-site/main").here.reachable, true);
  assert.equal(cards.find(p => p.id === "shed-site/feature-quote").here.reachable, false);
  const envelope = await at(shared, "/api/studio/previews/shed-site/main/frame", "127.0.0.1:9440");
  assert.equal(envelope.status, 200);
  assert.match(envelope.headers["content-security-policy"], /frame-src http:\/\/127\.0\.0\.1:9481;/);
  assert.match(envelope.html, /<iframe /);
  assert.doesNotMatch(envelope.headers["content-security-policy"], /\*/);
});

test("another device: the page's frame-src admits every slot origin, the tailnet ones included", () => {
  const cfg = { port: 9440, frontDoor: "desk", previews: { slots: [{ port: 9481, origin: "http://127.0.0.1:9481", origins: ["http://127.0.0.1:9481", "https://machine.example.ts.net:9481"] }] } };
  const fs_ = pageSec(cfg)["content-security-policy"].match(/frame-src [^;]*/)[0];
  assert.equal(fs_, "frame-src 'self' http://127.0.0.1:9481 https://machine.example.ts.net:9481 http://localhost:9481");
});


test("open by the worktree's FOLDER name (an agent linked shed-quote/feature-quote): the one preview it meant, never a guess", async (t) => {
  const w = world(t);
  const svc = previewService({ port: 9440, frontDoor: "desk", roots: { work: w.root }, dataDir: w.data }, { listeners: w.listeners, git: w.git, everyMs: 0, key: crypto.randomBytes(32) });
  const r = await route(svc, "/api/studio/previews/shed-quote/feature-quote/open");
  assert.equal(r.status, 200); assert.equal(r.body.preview.id, "shed-site/feature-quote", "the answer names the real id (the page puts it in the address bar)");
  assert.equal((await route(svc, "/api/studio/previews/shed-site/feature-quote/open")).body.origin, r.body.origin, "the feature-quote worktree's own slot");
  assert.notEqual((await route(svc, "/api/studio/previews/shed-site/main/open")).body.origin, r.body.origin, "never main's");
  assert.equal((await route(svc, "/api/studio/previews/shed/main/open")).body.preview.id, "shed-site/main", "the main checkout's folder too");
  assert.equal((await route(svc, "/api/studio/previews/shed-quote/main/open")).status, 404, "the folder of one worktree with another's branch: not a match");
  assert.equal((await route(svc, "/api/studio/previews/other/feature-quote/open")).status, 404, "an unrelated name: unknown, as before");
});

test("previewMeant: exactly one match or none (two worktrees that both fit are never guessed between)", async () => {
  const { previewMeant } = await import("../server/previews.mjs");
  const a = { id: "shed-site/tidy", project: "shed-site", worktree: "/w/shed-app-tidy" }, b = { id: "shed-site/tidy-2", project: "shed-site", worktree: "/x/shed-app-tidy" };
  assert.equal(previewMeant([a], "shed-app-tidy/tidy"), a);
  assert.equal(previewMeant([a, { ...a, id: "other/tidy" }], "shed-app-tidy/tidy"), null, "two fit: none");
  assert.equal(previewMeant([a, b], "shed-app-tidy/tidy"), a, "-2 is a different branch segment");
  for (const bad of ["", "x", "/tidy", "shed-app-tidy/", undefined]) assert.equal(previewMeant([a], bad), null, String(bad));
});

test("a standalone config keeps preview ownership after a restart even without an explicit data folder", async (t) => {
  const w = world(t), file = path.join(w.root, "studio.json");
  fs.writeFileSync(file, JSON.stringify({ port: 9440, frontDoor: "desk", roots: { work: w.root } }));
  const make = () => previewService(loadConfig(file, {}, { log() {} }), { listeners: w.listeners, git: w.git, everyMs: 0 });
  const first = make(), a = await route(first, "/api/studio/previews/shed-site/main/open");
  const next = make(), b = await route(next, "/api/studio/previews/shed-site/feature-quote/open");
  assert.notEqual(a.body.origin, b.body.origin, "the restarted Studio must not give A's old origin to B");
  assert.equal((await route(next, "/api/studio/previews/shed-site/main/open")).body.origin, a.body.origin);
});
